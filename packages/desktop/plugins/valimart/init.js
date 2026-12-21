// Valimart Harness 5.0 desktop workbench: one native entry for the company gateway,
// models, memory, ZenTao tasks, notices, shared resources, usage and extension links.

const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
const machine = require("./machine")

let cachedView = null
let cachedDialogs = null

function getView() {
    return cachedView || (cachedView = require("./view"))
}

function getDialogs() {
    return cachedDialogs || (cachedDialogs = require("./dialogs"))
}

const VALID_TABS = Object.freeze(["overview", "models", "memory", "tasks", "notices", "share", "usage"])

function startRemote() {
    return {
        models: machine.idle(),
        memory: machine.idle(),
        memoryStatus: machine.idle(),
        tasks: machine.idle(),
        taskDetail: machine.idle(),
        notices: machine.idle(),
        share: machine.idle(),
        usage: machine.idle(),
    }
}

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n")
    const Server = ctx.GetService("Server")
    const Dialog = ctx.GetService("Dialog")
    const Layout = ctx.GetService("Layout")
    const Toast = ctx.GetService("Toast")
    const System = ctx.GetService("System")
    const Commands = ctx.GetService("Commands")
    const App = ctx.GetService("App")

    const changed = ctx.CreateSignal()
    const editors = {
        origin: ctx.CreateEditor(""),
        account: ctx.CreateEditor(""),
        password: ctx.CreateEditor(""),
        memoryQuery: ctx.CreateEditor(""),
        memoryNote: ctx.CreateEditor(""),
        bindingAccount: ctx.CreateEditor(""),
        bindingPassword: ctx.CreateEditor(""),
        taskFields: [],
    }
    for (let editorIndex = 0; editorIndex < 10; editorIndex += 1) {
        editors.taskFields.push(ctx.CreateEditor(""))
    }

    const state = {
        status: null,
        statusRequest: "loading",
        originError: null,
        tab: "overview",
        pending: null,
        error: null,
        loginError: null,
        bindingError: null,
        memoryScope: "personal",
        memoryQuery: "",
        usageRange: "30d",
        taskPage: 1,
        selectedTaskId: null,
        expandedSkills: {},
        taskAction: null,
        remotes: startRemote(),
    }

    let disposed = false
    let statusSeq = 0
    const remoteSeq = {}
    const actions = {}

    const env = {
        I18n,
        state,
        changed,
        editors,
        remotes: state.remotes,
        actions,
        // 编辑器聚焦、光标和输入法变化不会触发 Changed，缓存必须跟随原生编辑器版本。
        version: (...fields) => [changed.Version(), I18n.Locale().id, ...fields.map((field) => field.Version())].join("|"),
    }

    function pageVersion() {
        if (state.tab === "overview" || !machine.signedIn(state.status)) return env.version(editors.origin)
        if (state.tab === "memory") return env.version(editors.memoryQuery, editors.memoryNote)
        return env.version()
    }

    for (const key of ["account", "password", "memoryQuery", "memoryNote", "bindingAccount", "bindingPassword"]) {
        editors[key].Changed.Connect(() => {
            changed.Fire()
        })
    }
    for (const editor of editors.taskFields) {
        editor.Changed.Connect(() => {
            changed.Fire()
        })
    }
    editors.origin.Changed.Connect(() => {
        state.originError = null
        fire()
    })
    editors.origin.Submitted.Connect(() => {
        void actions.configure()
    })
    editors.account.Submitted.Connect(() => {
        void actions.submitLogin()
    })
    editors.password.Submitted.Connect(() => {
        void actions.submitLogin()
    })
    editors.memoryQuery.Submitted.Connect((text) => {
        void actions.loadMemory(text)
    })
    editors.bindingAccount.Submitted.Connect(() => {
        void actions.submitBinding()
    })
    editors.bindingPassword.Submitted.Connect(() => {
        void actions.submitBinding()
    })

    function fire() {
        if (!disposed) changed.Fire()
    }

    function toastError(titleKey, detail) {
        if (!disposed) Toast.Error(I18n.T(titleKey), detail || I18n.T("error.request"))
    }

    function toastSuccess(titleKey, detail) {
        if (!disposed) Toast.Success(I18n.T(titleKey), detail)
    }

    async function rpc(method, input, timeout) {
        const response = await Server.RpcAsync("valimart.harness", method, input || {}, {
            timeout: timeout || 20,
        })
        return machine.unwrapRpc(response, I18n.T("error.request"))
    }

    function setRemote(key, next) {
        state.remotes[key] = next
        env.remotes = state.remotes
        fire()
    }

    async function loadRemote(key, loader) {
        if (disposed) return undefined
        const sequence = (remoteSeq[key] || 0) + 1
        remoteSeq[key] = sequence
        const previous = state.remotes[key]
        setRemote(key, machine.loading(previous))
        try {
            const data = await loader()
            if (disposed || remoteSeq[key] !== sequence) return undefined
            setRemote(key, machine.ready(data))
            return data
        } catch (error) {
            if (disposed || remoteSeq[key] !== sequence) return undefined
            setRemote(key, machine.failed(previous, machine.errorMessage(error, I18n.T("error.request"))))
            return undefined
        }
    }

    function cancelRemotes() {
        for (const key of Object.keys(remoteSeq)) {
            remoteSeq[key] = (remoteSeq[key] || 0) + 1
        }
        state.remotes = startRemote()
        env.remotes = state.remotes
    }

    function clearEmployeeProjection() {
        actions.cancelTaskDraft()
        cancelRemotes()
        state.selectedTaskId = null
        state.taskPage = 1
        state.expandedSkills = {}
        state.memoryQuery = ""
        state.bindingError = null
        editors.memoryQuery.SetText("")
        editors.memoryNote.SetText("")
        editors.bindingAccount.SetText("")
        editors.bindingPassword.SetText("")
        fire()
    }

    function syncStatus(next, quiet) {
        const previous = state.status
        if (!next || typeof next.phase !== "string") {
            state.statusRequest = "unavailable"
            fire()
            return
        }
        if (machine.signedIn(previous) && machine.signedIn(next) &&
            (previous.gatewayOrigin !== next.gatewayOrigin || previous.employee?.employeeId !== next.employee?.employeeId)) {
            clearEmployeeProjection()
        }
        state.status = next
        state.statusRequest = "ready"
        if (typeof next.lastError === "string" && next.lastError) {
            state.error = next.lastError
            if (!quiet) toastError("toast.gatewayError", next.lastError)
        } else {
            state.error = null
        }
        // 后台状态可能晚于输入到达，只同步未改动的地址，保留手填草稿。
        if (state.pending !== "configure" && next.gatewayOrigin && !editors.origin.Focused() && editors.origin.Text() === (previous?.gatewayOrigin || "")) {
            editors.origin.SetText(next.gatewayOrigin)
        }
        if (!machine.signedIn(next)) {
            if (machine.signedIn(previous)) clearEmployeeProjection()
            else fire()
            return
        }
        fire()
        ensureTab(state.tab, false)
    }

    actions.refreshStatus = async (quiet) => {
        if (disposed) return
        const sequence = ++statusSeq
        state.statusRequest = "loading"
        fire()
        try {
            const next = await rpc("status", {})
            if (disposed || sequence !== statusSeq) return
            syncStatus(next, quiet === true)
        } catch {
            if (disposed || sequence !== statusSeq) return
            state.statusRequest = "unavailable"
            fire()
        }
    }

    async function runPending(label, run) {
        if (state.pending) return undefined
        state.pending = label
        state.error = null
        fire()
        try {
            return await run()
        } catch (error) {
            if (label === "configure" || label === "discover") {
                state.statusRequest = "unavailable"
                return
            }
            const message = machine.errorMessage(error, I18n.T("error.request"))
            state.error = message
            toastError("toast.operationFailed", message)
            return undefined
        } finally {
            state.pending = null
            fire()
        }
    }

    actions.configure = async () => {
        if (disposed || state.pending || state.status?.originSource === "environment") return
        const origin = editors.origin.Text().trim()
        if (!origin) {
            Toast.Error(I18n.T("toast.originRequired"), I18n.T("placeholder.gatewayOrigin"))
            return
        }
        await runPending("configure", async () => {
            state.originError = null
            const next = await rpc("configure", { origin }, 15)
            if (disposed) return
            if (!next?.gatewayOrigin || next.lastError || next.originSource !== "manual") {
                // 验证失败只属于本次输入，不能写进当前网关的状态。
                if (editors.origin.Text().trim() === origin) {
                    state.originError = next?.lastError || I18n.T("toast.saveFailed")
                }
                if (!state.status || state.statusRequest === "unavailable") void actions.refreshStatus(true)
                return
            }
            statusSeq += 1
            syncStatus(next, true)
            if (editors.origin.Text().trim() !== origin) return
            editors.origin.SetText(next.gatewayOrigin)
            toastSuccess("toast.originSaved")
        })
    }

    actions.discover = async () => {
        await runPending("discover", async () => {
            state.originError = null
            const next = await rpc("discover", {}, 15)
            statusSeq += 1
            syncStatus(next, true)
            if (next && !next.lastError) toastSuccess("toast.discoverDone")
        })
    }

    function openLoginDialog() {
        editors.account.SetText("")
        editors.password.SetText("")
        state.loginError = null
        fire()
        Dialog.Open("login", {})
    }

    actions.openLogin = () => {
        if (!state.status?.gatewayOrigin || state.statusRequest === "unavailable") {
            actions.openWorkbench("overview")
            return
        }
        openLoginDialog()
    }

    actions.closeLogin = () => {
        editors.account.SetText("")
        editors.password.SetText("")
        state.loginError = null
        Dialog.Close()
        fire()
    }

    function cleanupLoginDismiss() {
        editors.account.SetText("")
        editors.password.SetText("")
        state.loginError = null
        fire()
    }

    actions.submitLogin = async () => {
        if (state.pending === "login") return
        const account = editors.account.Text().trim()
        const password = editors.password.Text()
        if (!account || !password) {
            state.loginError = I18n.T("login.required")
            fire()
            return
        }
        await runPending("login", async () => {
            try {
                const next = await rpc("login", { account, password }, 20)
                const signedIn = machine.signedIn(next) && next && next.employee
                if (!signedIn) {
                    state.status = next || state.status
                    state.statusRequest = "ready"
                    state.loginError = next && next.lastError ? next.lastError : I18n.T("login.failed")
                    fire()
                    return
                }
                Dialog.Close()
                state.loginError = null
                statusSeq += 1
                syncStatus(next, true)
                toastSuccess("toast.loginSuccess", next.employee.displayName)
            } finally {
                editors.password.SetText("")
                fire()
            }
        })
    }

    actions.logout = async () => {
        const confirmed = await Dialog.ConfirmAsync({
            title: I18n.T("logout.title"),
            body: I18n.T("logout.body"),
            confirmLabel: I18n.T("action.logout"),
            cancelLabel: I18n.T("action.cancel"),
            destructive: true,
        })
        if (!confirmed) return
        await runPending("logout", async () => {
            const next = await rpc("logout", {}, 15)
            statusSeq += 1
            clearEmployeeProjection()
            syncStatus(next, true)
            toastSuccess("toast.logoutDone")
        })
    }

    actions.setTab = (tab) => {
        if (!VALID_TABS.includes(tab)) return
        state.tab = tab
        fire()
        ensureTab(tab, false)
    }

    actions.openWorkbench = (tab) => {
        if (tab && VALID_TABS.includes(tab)) state.tab = tab
        fire()
        const route = App.Route()
        if (route && route.kind === "session") {
            Layout.OpenPanel("workbench", { mode: "select" })
        } else {
            Layout.OpenSettings("valimart")
            ensureTab(state.tab, false)
        }
    }

    actions.openAdmin = () => {
        const origin = state.status && typeof state.status.gatewayOrigin === "string" ? state.status.gatewayOrigin : ""
        if (!/^https?:\/\/[^/]+$/i.test(origin)) {
            toastError("toast.noGateway")
            return
        }
        System.OpenExternal(`${origin}/admin/`)
    }

    actions.openRemoteDevice = () => {
        if (!Commands.Run("ssh.add")) toastError("toast.commandUnavailable")
    }

    actions.openBrowserSettings = () => {
        // 跨插件设置页需使用宿主全限定键，避免被归一化为 valimart.browser。
        Layout.OpenSettings("browser.browser")
    }

    actions.openToolSettings = () => {
        // 计算机控制与机器人集成由宿主的扩展 / MCP 设置管理，不再打开无指向的通用设置页。
        Layout.OpenSettings("extensions")
    }

    actions.openAutomation = () => {
        // automations.open 是无参数命令；传空字符串会被当成 slash 输入分发而无法打开页面。
        if (!Commands.Run("automations.open")) toastError("toast.commandUnavailable")
    }

    function gatewayData(value, fallbackKey) {
        const result = machine.gateway(value, I18n.T(fallbackKey))
        if (!result.ok) throw new Error(machine.gatewayError(result, I18n.T(fallbackKey)))
        return result.data
    }

    async function fetchModels() {
        const value = await rpc("models", {}, 20)
        return gatewayData(value, "error.models") || { models: [], default: null, health: "unknown" }
    }

    async function fetchMemory(query) {
        const queryText = String(query || "").trim()
        state.memoryQuery = queryText
        const input = { scope: state.memoryScope }
        if (queryText) input.query = queryText
        const value = await rpc("memory", input, 20)
        return gatewayData(value, "error.memory") || {}
    }

    async function fetchMemoryStatus() {
        const value = await rpc("memoryStatus", {}, 15)
        return gatewayData(value, "error.memoryStatus") || {}
    }

    async function fetchTasks(page) {
        const pageNumber = Math.max(1, Math.trunc(Number(page) || 1))
        state.taskPage = pageNumber
        const value = await rpc("tasks", { page: pageNumber }, 20)
        return gatewayData(value, "error.tasks") || { kind: "list", page: pageNumber, total: 0, limit: 20, tasks: [] }
    }

    async function fetchTask(id) {
        const value = await rpc("task", { id }, 20)
        return gatewayData(value, "error.task") || {}
    }

    async function fetchNotices() {
        const value = await rpc("notices", {}, 15)
        const result = machine.gateway(value, I18n.T("error.notices"))
        if (!result.ok) throw new Error(machine.gatewayError(result, I18n.T("error.notices")))
        const data = machine.asObject(result.data)
        return { items: machine.asArray(data.items) }
    }

    async function fetchShare() {
        const value = await rpc("shareConfig", {}, 20)
        return gatewayData(value, "error.share") || { mcpServers: [], skills: [] }
    }

    async function fetchUsage() {
        const value = await rpc("usage", { range: state.usageRange }, 20)
        return gatewayData(value, "error.usage") || { state: "unavailable" }
    }

    actions.loadModels = () => loadRemote("models", fetchModels)
    actions.loadMemory = (query) => loadRemote("memory", () => fetchMemory(query === undefined ? state.memoryQuery : query))
    actions.loadMemoryStatus = () => loadRemote("memoryStatus", fetchMemoryStatus)
    actions.loadTasks = (page) => loadRemote("tasks", () => fetchTasks(page === undefined ? state.taskPage : page))
    actions.loadTask = (id) =>
        loadRemote("taskDetail", async () => {
            const data = await fetchTask(id)
            if (data && data.kind === "binding") {
                // A missing permission is the task's current state, not a transport failure.
                return data
            }
            return data
        })
    actions.loadNotices = () => loadRemote("notices", fetchNotices)
    actions.loadShare = () => loadRemote("share", fetchShare)
    actions.loadUsage = () => loadRemote("usage", fetchUsage)

    actions.setMemoryScope = (scope) => {
        if (!["personal", "role", "company"].includes(scope)) return
        state.memoryScope = scope
        fire()
        void actions.loadMemory("")
    }

    actions.clearMemorySearch = () => {
        editors.memoryQuery.SetText("")
        state.memoryQuery = ""
        fire()
        void actions.loadMemory("")
    }

    actions.saveMemoryNote = async () => {
        const text = editors.memoryNote.Text().trim()
        const length = [...text].length
        if (length < 1 || length > 500) {
            Toast.Error(I18n.T("toast.noteInvalid"), I18n.T("memory.noteDescription", { scope: I18n.T(`memory.${state.memoryScope}`) }))
            return
        }
        await runPending("memoryNote", async () => {
            const value = await rpc("memoryNote", { scope: state.memoryScope, text }, 20)
            const result = machine.gateway(value, I18n.T("error.memory"))
            if (!result.ok) {
                toastError("toast.saveFailed", machine.gatewayError(result, I18n.T("error.memory")))
                return
            }
            editors.memoryNote.SetText("")
            toastSuccess("toast.noteSaved")
            await actions.loadMemory("")
        })
    }

    actions.openTask = (id) => {
        const taskId = machine.integer(id, 0)
        if (taskId <= 0) return
        actions.cancelTaskDraft()
        state.selectedTaskId = taskId
        state.remotes.taskDetail = machine.idle()
        fire()
        void actions.loadTask(taskId)
    }

    actions.openTaskFromNotice = (taskId) => {
        state.tab = "tasks"
        actions.openTask(taskId)
    }

    actions.closeTask = () => {
        actions.cancelTaskDraft()
        state.selectedTaskId = null
        remoteSeq.taskDetail = (remoteSeq.taskDetail || 0) + 1
        state.remotes.taskDetail = machine.idle()
        fire()
    }

    actions.openTaskNative = async (id) => {
        await runPending("taskNative", async () => {
            const value = await rpc("taskNative", { id }, 15)
            const data = gatewayData(value, "error.task")
            const url = data && typeof data.url === "string" ? data.url : ""
            if (!/^https?:\/\//i.test(url)) throw new Error(I18n.T("error.taskNativeUrl"))
            System.OpenExternal(url)
        })
    }

    function visibleFields(form) {
        return machine.asArray(form && form.fields).filter(
            (field) => field && typeof field.name === "string" && field.type !== "hidden",
        )
    }

    function clearTaskDialog() {
        state.taskAction = null
        for (const editor of editors.taskFields) editor.SetText("")
        fire()
    }

    actions.openTaskForm = (taskId, form) => {
        if (!form || typeof form !== "object") return
        const values = machine.taskInitialValues(form)
        state.taskAction = {
            taskId,
            form,
            values,
            error: null,
            invalidField: null,
            submitting: false,
        }
        const fields = visibleFields(form)
        fields.forEach((field, index) => {
            const editor = editors.taskFields[index]
            if (!editor) return
            editor.SetText(String(values[field.name] ?? ""))
        })
        fire()
        Dialog.Open("task-action", {})
    }

    actions.closeTaskForm = () => {
        Dialog.Close()
        clearTaskDialog()
    }

    function cleanupTaskDialogDismiss() {
        clearTaskDialog()
    }

    actions.setTaskField = (name, value) => {
        if (!state.taskAction) return
        state.taskAction.values = {
            ...state.taskAction.values,
            [name]: String(value ?? ""),
        }
        state.taskAction.invalidField = null
        fire()
    }

    actions.submitTaskAction = async () => {
        const current = state.taskAction
        if (!current || current.submitting) return
        const fields = visibleFields(current.form)
        let values = { ...current.values }
        fields.forEach((field, index) => {
            if (field.type === "select" || field.type === "checkbox") return
            const editor = editors.taskFields[index]
            if (editor) values[field.name] = editor.Text()
        })
        const validation = machine.validateTask(current.form, values)
        if (!validation.ok) {
            state.taskAction = {
                ...current,
                values,
                invalidField: validation.field,
                error: I18n.T("tasks.form.invalid"),
            }
            fire()
            return
        }
        const payload = machine.taskPayload(current.form, values)
        state.taskAction = { ...current, values, submitting: true, error: null, invalidField: null }
        fire()
        try {
            const value = await rpc("taskAction", { id: current.taskId, action: current.form.id, fields: payload }, 20)
            const result = machine.gateway(value, I18n.T("error.taskAction"))
            const data = machine.asObject(result.data)
            if (!result.ok) {
                if (!state.taskAction) return
                state.taskAction = {
                    ...state.taskAction,
                    submitting: false,
                    error: machine.gatewayError(result, I18n.T("error.taskAction")),
                }
                fire()
                return
            }
            if (data.kind && data.kind !== "saved") {
                if (!state.taskAction) return
                state.taskAction = {
                    ...state.taskAction,
                    submitting: false,
                    error: I18n.T("error.taskAction"),
                }
                fire()
                return
            }
            Dialog.Close()
            clearTaskDialog()
            toastSuccess("toast.taskSaved")
            await actions.loadTasks(state.taskPage)
            await actions.loadTask(current.taskId)
        } catch (error) {
            if (state.taskAction) {
                state.taskAction = {
                    ...state.taskAction,
                    submitting: false,
                    error: machine.errorMessage(error, I18n.T("error.taskAction")),
                }
                fire()
            }
        }
    }

    actions.openBinding = () => {
        editors.bindingAccount.SetText("")
        editors.bindingPassword.SetText("")
        state.bindingError = null
        fire()
        Dialog.Open("task-bind", {})
    }

    actions.closeBinding = () => {
        editors.bindingAccount.SetText("")
        editors.bindingPassword.SetText("")
        state.bindingError = null
        Dialog.Close()
        fire()
    }

    function cleanupBindingDismiss() {
        editors.bindingAccount.SetText("")
        editors.bindingPassword.SetText("")
        state.bindingError = null
        fire()
    }

    actions.submitBinding = async () => {
        if (state.pending === "bind") return
        const account = editors.bindingAccount.Text().trim()
        const credential = editors.bindingPassword.Text()
        if (!account || !credential) {
            state.bindingError = I18n.T("login.required")
            fire()
            return
        }
        await runPending("bind", async () => {
            try {
                const value = await rpc("taskBind", { account, password: credential }, 20)
                const result = machine.gateway(value, I18n.T("error.bind"))
                if (!result.ok) {
                    state.bindingError = machine.gatewayError(result, I18n.T("error.bind"))
                    fire()
                    return
                }
                Dialog.Close()
                state.bindingError = null
                toastSuccess("toast.bindDone")
                await actions.loadTasks(1)
            } finally {
                editors.bindingPassword.SetText("")
                fire()
            }
        })
    }

    actions.ackNotice = async (id) => {
        const label = `ack:${id}`
        await runPending(label, async () => {
            const value = await rpc("noticeAck", { id }, 15)
            const result = machine.gateway(value, I18n.T("error.noticeAck"))
            if (!result.ok) {
                toastError("toast.ackFailed", machine.gatewayError(result, I18n.T("error.noticeAck")))
                return
            }
            const current = machine.asObject(state.remotes.notices.data)
            const items = machine.asArray(current.items).filter((item) => !item || machine.integer(item.id, -1) !== id)
            state.remotes.notices = machine.ready({ items })
            if (state.status) {
                state.status = {
                    ...state.status,
                    noticeCount: Math.max(0, machine.integer(state.status.noticeCount, items.length) - 1),
                }
            }
            fire()
            toastSuccess("toast.ackDone")
        })
    }

    actions.toggleSkill = (name) => {
        state.expandedSkills = {
            ...state.expandedSkills,
            [name]: state.expandedSkills[name] !== true,
        }
        fire()
    }

    actions.setUsageRange = (range) => {
        if (!["7d", "30d", "all"].includes(range)) return
        state.usageRange = range
        fire()
        void actions.loadUsage()
    }

    function ensureTab(tab, force) {
        // 退出时远程内容已清空，继续读取员工页会永久停留在等待状态。
        if (disposed || !machine.signedIn(state.status)) return
        if (tab === "models" && (force || state.remotes.models.status === "idle")) void actions.loadModels()
        else if (tab === "memory") {
            if (force || state.remotes.memory.status === "idle") void actions.loadMemory(state.memoryQuery)
            if (force || state.remotes.memoryStatus.status === "idle") void actions.loadMemoryStatus()
        } else if (tab === "tasks") {
            if (force || state.remotes.tasks.status === "idle") void actions.loadTasks(state.taskPage)
            if (state.selectedTaskId !== null && (force || state.remotes.taskDetail.status === "idle")) {
                void actions.loadTask(state.selectedTaskId)
            }
        } else if (tab === "notices" && (force || state.remotes.notices.status === "idle")) {
            void actions.loadNotices()
        } else if (tab === "share" && (force || state.remotes.share.status === "idle")) {
            void actions.loadShare()
        } else if (tab === "usage" && (force || state.remotes.usage.status === "idle")) {
            void actions.loadUsage()
        }
    }

    function eventPayload(payload) {
        if (!payload || typeof payload !== "object") return null
        if (payload.output !== undefined) return payload.output
        if (payload.data && typeof payload.data === "object" && payload.data.output !== undefined) {
            return payload.data.output
        }
        if (payload.data && typeof payload.data === "object" && (payload.data.items !== undefined || payload.data.phase !== undefined)) {
            return payload.data
        }
        return payload
    }

    Server.OnEvent("rpc.valimart.harness.changed").Connect((event) => {
        const payload = eventPayload(event.data)
        if (payload && typeof payload === "object" && typeof payload.phase === "string") {
            statusSeq += 1
            syncStatus(payload, true)
        }
    })

    Server.OnEvent("rpc.valimart.harness.notices").Connect((event) => {
        const payload = eventPayload(event.data)
        if (payload && typeof payload === "object" && Array.isArray(payload.items)) {
            state.remotes.notices = machine.ready({ items: payload.items })
            if (state.status) {
                state.status = { ...state.status, noticeCount: payload.items.length }
            }
            fire()
        }
    })

    if (Server.Connected != null) {
        Server.Connected.Connect((connected) => {
            if (connected) void actions.refreshStatus(true)
            else {
                statusSeq += 1
                actions.cancelTaskDraft()
                state.statusRequest = "unavailable"
                fire()
            }
        })
    }
    Server.OnEvent("plugin.updated").Connect(() => {
        if (state.statusRequest === "unavailable") void actions.refreshStatus(true)
    })
    I18n.Changed.Connect(() => {
        fire()
    })

    // Commands and titlebar use the same single-entry navigation contract as the sidebar.
    ctx.AddCommand({
        id: "open",
        title: I18n.T("command.open"),
        description: I18n.T("command.openDescription"),
        group: I18n.T("command.group"),
        keywords: "valimart company gateway zentao memory models usage company drive",
        slash: { name: "valimart" },
        run: () => actions.openWorkbench(),
    })
    ctx.AddCommand({
        id: "login",
        title: I18n.T("command.login"),
        group: I18n.T("command.group"),
        keywords: "valimart sign in gateway account",
        run: () => actions.openLogin(),
    })
    ctx.AddCommand({
        id: "extensions",
        title: I18n.T("command.extensions"),
        group: I18n.T("command.group"),
        keywords: "valimart remote device browser automation bots mcp admin",
        run: () => Layout.OpenSettings("valimart-extensions"),
    })

    ctx.AddTitlebarItem({
        id: "status",
        show() {
            const status = state.status
            if (!status && state.statusRequest === "loading") {
                return { label: I18n.T("titlebar.connecting"), title: I18n.T("titlebar.connecting"), icon: "valimart", busy: true }
            }
            if (!status?.gatewayOrigin || state.statusRequest === "unavailable") {
                return { label: I18n.T("titlebar.gateway"), title: I18n.T("titlebar.gatewayTitle"), icon: "valimart" }
            }
            if (machine.signedIn(status) && status.employee) {
                const count = machine.integer(status.noticeCount, 0)
                return {
                    label: count > 0
                        ? I18n.T("titlebar.employeeNotices", { name: status.employee.displayName, count })
                        : status.employee.displayName,
                    title: I18n.T("titlebar.employeeTitle", { name: status.employee.displayName, account: status.employee.employeeId }),
                    icon: "valimart",
                    busy: state.pending === "login" || state.pending === "configure" || state.pending === "discover",
                }
            }
            return {
                label: I18n.T("titlebar.signIn"),
                title: I18n.T("titlebar.signInTitle"),
                icon: "valimart",
            }
        },
        run: () => actions.openWorkbench(),
    })

    ctx.AddSlot({
        id: "workbench",
        at: "sidebar.section",
        order: 20,
        render: (renderView) =>
            renderView.Memo("valimart-sidebar-entry", env.version(), () => {
                const status = state.status
                const phase = state.statusRequest === "unavailable" ? "unavailable" : machine.statusPhase(status)
                const noticeCount = status ? machine.integer(status.noticeCount, 0) : 0
                const indicatorColor = !status
                    ? "icon-weaker"
                    : phase === "ready"
                      ? "status-success"
                      : phase === "degraded" || phase === "needs-origin" || phase === "unavailable"
                        ? "status-warning"
                        : "icon-weaker"
                return ui.row(
                    {
                        key: "valimart-sidebar-workbench",
                        w: "full",
                        h: 32,
                        px: 8,
                        gap: 8,
                        radius: 6,
                        align: "center",
                        role: "button",
                        label: I18n.T("sidebar.title"),
                        hover: "surface-hover",
                        onPress: () => actions.openWorkbench(),
                    },
                    [
                        ui.icon("valimart", { size: 16, color: "icon-base" }),
                        ui.text(I18n.T("sidebar.title"), {
                            size: 13,
                            weight: "medium",
                            lineHeight: 18,
                            color: "text-base",
                            grow: 1,
                            noWrap: true,
                            truncate: true,
                        }),
                        ui.box({ w: 6, h: 6, radius: 3, fill: indicatorColor, shrink: false }),
                        ...(noticeCount > 0
                            ? [
                                  ui.badge({
                                      key: "valimart-sidebar-notice-count",
                                      text: noticeCount > 99 ? "99+" : String(noticeCount),
                                      variant: "warning",
                                  }),
                              ]
                            : []),
                    ],
                )
            }),
    })

    ctx.AddPanel({
        id: "workbench",
        title: I18n.T("panel.title"),
        description: I18n.T("panel.description"),
        icon: "valimart",
        order: 20,
        width: 440,
        mobile: {
            title: I18n.T("panel.title"),
            order: 20,
            kind: "drawer",
            icon: "valimart",
            cached: true,
        },
        render: (renderView) =>
            renderView.Memo("valimart-panel", pageVersion(), () => getView().page(env, {}, true)),
    })

    ctx.AddSettingsPage({
        id: "valimart",
        icon: "valimart",
        title: I18n.T("settings.workbenchTitle"),
        description: I18n.T("settings.workbenchDescription"),
        entries: [
            { id: "valimart-overview", title: I18n.T("settings.entryOverview"), description: I18n.T("settings.entryOverviewDescription"), keywords: "valimart company gateway employee sign in" },
            { id: "valimart-models", title: I18n.T("settings.entryModels"), description: I18n.T("settings.entryModelsDescription"), keywords: "valimart company models provider" },
            { id: "valimart-memory", title: I18n.T("settings.entryMemory"), description: I18n.T("settings.entryMemoryDescription"), keywords: "valimart krouter memory recall note" },
            { id: "valimart-tasks", title: I18n.T("settings.entryTasks"), description: I18n.T("settings.entryTasksDescription"), keywords: "valimart zentao tasks work hours" },
        ],
        render: (renderView) =>
            renderView.Memo("valimart-settings", pageVersion(), () => getView().page(env, {}, false)),
    })

    ctx.AddSettingsPage({
        id: "valimart-extensions",
        icon: "extensions",
        title: I18n.T("settings.extensionsTitle"),
        description: I18n.T("settings.extensionsDescription"),
        entries: [
            { id: "valimart-open-workbench", title: I18n.T("extensions.workbench.title"), description: I18n.T("extensions.workbench.description"), keywords: "company drive zentao files" },
            { id: "valimart-open-admin", title: I18n.T("extensions.admin.title"), description: I18n.T("extensions.admin.description"), keywords: "gateway admin" },
            { id: "valimart-open-remote", title: I18n.T("extensions.remote.title"), description: I18n.T("extensions.remote.description"), keywords: "remote device ssh server" },
            { id: "valimart-open-browser", title: I18n.T("extensions.browser.title"), description: I18n.T("extensions.browser.description"), keywords: "browser automation computer use" },
            { id: "valimart-open-computer", title: I18n.T("extensions.computer.title"), description: I18n.T("extensions.computer.description"), keywords: "computer use cua mcp" },
            { id: "valimart-open-automation", title: I18n.T("extensions.automation.title"), description: I18n.T("extensions.automation.description"), keywords: "automations scheduled" },
            { id: "valimart-open-bots", title: I18n.T("extensions.bots.title"), description: I18n.T("extensions.bots.description"), keywords: "bots telegram feishu lark discord wecom dingtalk mcp" },
        ],
        render: (renderView) =>
            renderView.Memo("valimart-extensions-page", env.version(), () => getView().extensions(env)),
    })

    ctx.AddDialog({
        id: "login",
        title: I18n.T("login.title"),
        size: "normal",
        render: (renderView) =>
            renderView.Memo("valimart-login-dialog", env.version(editors.account, editors.password), () => getDialogs().login(env)),
        onDismiss: cleanupLoginDismiss,
    })

    require("./task-draft")(ctx, env, { Server, Dialog, Layout, Toast })

    ctx.AddDialog({
        id: "task-action",
        title: I18n.T("tasks.form.fallbackTitle"),
        size: "tall",
        render: (renderView) =>
            renderView.Memo("valimart-task-dialog", env.version(...editors.taskFields), () => getDialogs().taskAction(env)),
        onDismiss: cleanupTaskDialogDismiss,
    })

    ctx.AddDialog({
        id: "task-bind",
        title: I18n.T("tasks.bindDialogTitle"),
        size: "normal",
        render: (renderView) =>
            renderView.Memo("valimart-bind-dialog", env.version(editors.bindingAccount, editors.bindingPassword), () => getDialogs().taskBind(env)),
        onDismiss: cleanupBindingDismiss,
    })

    ctx.Disposing.Connect(() => {
        disposed = true
        statusSeq += 1
        for (const key of Object.keys(remoteSeq)) remoteSeq[key] = (remoteSeq[key] || 0) + 1
    })

    task.delay(0, () => {
        if (!disposed) void actions.refreshStatus(true)
    })
})
