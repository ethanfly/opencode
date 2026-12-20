import { expect } from "bun:test"
import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { KV } from "@opencode/core/kv"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { ValimartPlugin } from "@opencode/core/plugin/valimart/index"
import { Rpc } from "@opencode/core/rpc"
import { WebSearch } from "@opencode/core/websearch"
import { Valimart } from "@opencode/schema/valimart"
import { Effect } from "effect"
import { withEnv } from "../fixture/env"
import { testEffect } from "../lib/effect"
import { eventually } from "../lib/eventually"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)

const employee = {
  employeeId: "emp-1",
  displayName: "测试员工",
  roleId: "dev",
  writableScopes: ["personal", "role"],
}
const sessionToken = "session-token-7f3a9c2e"
const integrationID = Integration.ID.make("valimart.harness")

const catalog = {
  object: "list",
  data: [
    {
      id: "chat-1",
      name: "Chat One",
      protocol: "chat-completions",
      protocols: ["chat-completions"],
      supportsImage: true,
      contextWindow: 128_000,
      maxOutputTokens: 8_192,
      reasoningLevels: ["low", "high"],
      defaultReasoningLevel: "high",
    },
    {
      id: "image-1",
      name: "Image One",
      protocol: "images",
      protocols: ["images"],
    },
  ],
  default: "chat-1",
  status: "ready",
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })

const withGateway = <A, E, R>(run: (origin: string, state: GatewayState) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const state: GatewayState = {
        issuedToken: undefined,
        revoked: false,
        forceCatalogUnauthorized: false,
        catalogRequests: 0,
        deleteRequests: 0,
        searchRequests: 0,
      }
      const server = Bun.serve({
        port: 0,
        fetch: async (request) => {
          const url = new URL(request.url)
          const token = request.headers.get("x-valimart-session")
          const authorized = token === state.issuedToken && !state.revoked

          if (url.pathname === "/desk/api/session") {
            if (request.method === "POST") {
              const body = (await request.json()) as { password?: string }
              if (body.password !== "right-password") return json({ error: { message: "invalid credentials" } }, 401)
              state.issuedToken = sessionToken
              state.revoked = false
              return json({ token: sessionToken, expiresAt: Date.now() + 3_600_000, employee })
            }
            if (request.method === "DELETE") {
              state.deleteRequests++
              if (authorized) state.revoked = true
              return new Response(null, { status: 204 })
            }
            if (!authorized) return json({ error: { message: "unauthorized" } }, 401)
            return json({ employee, expiresAt: Date.now() + 3_600_000 })
          }

          if (!authorized) return json({ error: { message: "unauthorized" } }, 401)

          if (url.pathname === "/desk/model-api/v1/models") {
            state.catalogRequests++
            if (state.forceCatalogUnauthorized) return json({ error: { message: "expired" } }, 401)
            return json(catalog)
          }
          if (url.pathname === "/desk/share-config") return json({ skills: [], mcpServers: [] })
          if (url.pathname === "/desk/notices") return json({ items: [] })
          if (url.pathname === "/desk/tool-api/v1/search" && request.method === "POST") {
            state.searchRequests++
            return json({
              results: [
                { title: "Safe", url: "https://example.com/safe", description: "safe result" },
                { title: "Blocked", url: "javascript:alert(1)", description: "not a web result" },
                { url: "http://example.com/second" },
              ],
            })
          }
          return json({ error: { message: "not found" } }, 404)
        },
      })
      return { server, state }
    }),
    ({ server, state }) => run(server.url.origin, state),
    ({ server }) => Effect.promise(() => server.stop(true)),
  )

type GatewayState = {
  issuedToken?: string
  revoked: boolean
  forceCatalogUnauthorized: boolean
  catalogRequests: number
  deleteRequests: number
  searchRequests: number
}

const startPlugin = Effect.gen(function* () {
  const plugins = yield* Plugin.Service
  const host = yield* PluginHost.make(plugins, "test")
  yield* ValimartPlugin.Plugin.effect(host)
  const rpc = yield* Rpc.Service
  return rpc.client(Valimart.Definition)
})

it.live("keeps the employee token in credentials and cleans providers on logout", () =>
  withGateway((origin, gateway) =>
    withEnv(
      {
        VALIMART_GATEWAY_ORIGIN: origin,
        HUILIMA_GATEWAY_ORIGIN: undefined,
        VALIMART_FASTSH_PATH: undefined,
      },
      () =>
        Effect.gen(function* () {
          const client = yield* startPlugin
          const credentials = yield* Credential.Service
          const provider = yield* KV.Service
          const websearch = yield* WebSearch.Service
          const models = yield* Model.Service

          yield* websearch.transform((editor) =>
            editor.add({
              id: WebSearch.ID.make("local"),
              name: "Local search",
              execute: () => Effect.succeed([]),
            }),
          )
          yield* provider.set(WebSearch.ProviderKey, "local")

          const initial = yield* eventually(client.status({}), (status) => status.phase === "signed-out")
          expect(JSON.stringify(initial)).not.toContain(sessionToken)

          const rejected = yield* client.login({ account: "alice", password: "wrong-password" })
          expect(rejected.phase).toBe("signed-out")
          expect(rejected.lastError).toBe("invalid credentials")
          expect(yield* credentials.list(integrationID)).toEqual([])

          const signedIn = yield* client.login({ account: "alice", password: "right-password" })
          expect(signedIn.phase).toBe("ready")
          expect(signedIn.employee?.displayName).toBe("测试员工")
          expect(signedIn.modelCount).toBe(2)
          expect(signedIn.defaultModel).toBe("chat-1")
          expect(JSON.stringify(signedIn)).not.toContain(sessionToken)

          const stored = yield* credentials.list(integrationID)
          expect(stored).toHaveLength(1)
          expect(stored[0]?.value.type).toBe("key")
          expect(stored[0]?.value.type === "key" ? stored[0].value.key : undefined).toBe(sessionToken)

          const listed = yield* client.models({})
          expect(listed.ok).toBe(true)
          expect(typeof listed.data === "object" && listed.data !== null ? JSON.stringify(listed.data) : "").not.toContain(
            sessionToken,
          )

          const chatModels = yield* models.available()
          expect(chatModels.map((model) => String(model.id))).toEqual(["chat-1"])
          const imageModels = yield* models.available(["image"])
          expect(imageModels.map((model) => String(model.id))).toEqual(["image-1"])
          expect(imageModels[0]?.type).toBe("image")
          expect(imageModels[0]?.package).toBe("@opencode/ai/providers/openai-compatible/images")
          expect(imageModels[0]?.capabilities).toEqual({ tools: false, input: ["text"], output: ["image"] })

          const searchProviders = yield* websearch.providers()
          expect(searchProviders.map((item) => String(item.id))).toContain("valimart")
          expect(yield* websearch.default()).toMatchObject({ id: "local", name: "Local search" })

          const search = yield* websearch.query({
            query: "valimart",
            providerID: WebSearch.ID.make("valimart"),
          })
          expect(String(search.providerID)).toBe("valimart")
          expect(search.results).toEqual([
            { url: "https://example.com/safe", title: "Safe", content: "safe result", time: {} },
            { url: "http://example.com/second", time: {} },
          ])
          expect(gateway.searchRequests).toBe(1)

          const signedOut = yield* client.logout({})
          expect(signedOut.phase).toBe("signed-out")
          expect(gateway.deleteRequests).toBe(1)
          expect(gateway.revoked).toBe(true)
          expect(yield* credentials.list(integrationID)).toEqual([])
          expect((yield* models.available()).map((model) => String(model.id))).toEqual([])
          expect((yield* models.available(["image"])).map((model) => String(model.id))).toEqual([])
          expect((yield* websearch.providers()).map((item) => String(item.id))).toEqual(["local"])
          expect(yield* websearch.default()).toMatchObject({ id: "local", name: "Local search" })
        }),
    ),
  ),
)

it.live("drops the session on a gateway 401 without retrying the request", () =>
  withGateway((origin, gateway) =>
    withEnv(
      {
        VALIMART_GATEWAY_ORIGIN: origin,
        HUILIMA_GATEWAY_ORIGIN: undefined,
        VALIMART_FASTSH_PATH: undefined,
      },
      () =>
        Effect.gen(function* () {
          const client = yield* startPlugin
          const credentials = yield* Credential.Service
          const websearch = yield* WebSearch.Service
          const models = yield* Model.Service

          yield* eventually(client.status({}), (status) => status.phase === "signed-out")
          yield* client.login({ account: "alice", password: "right-password" })
          expect(gateway.catalogRequests).toBe(1)

          gateway.forceCatalogUnauthorized = true
          const result = yield* client.models({})
          expect(result.ok).toBe(false)
          expect(result.status).toBe(401)
          expect(gateway.catalogRequests).toBe(2)

          const status = yield* client.status({})
          expect(status.phase).toBe("signed-out")
          expect(yield* credentials.list(integrationID)).toEqual([])
          expect((yield* models.available()).map((model) => String(model.id))).toEqual([])
          expect((yield* models.available(["image"])).map((model) => String(model.id))).toEqual([])
          expect((yield* websearch.providers()).map((item) => String(item.id))).not.toContain("valimart")
        }),
    ),
  ),
)
