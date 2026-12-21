// Native dialogs for Valimart sign-in and ZenTao form actions.

const ui = require("@opencode/ui")
const machine = require("./machine")

const view = {}

const LABEL = Object.freeze({
    size: 13,
    weight: "medium",
    lineHeight: 16,
    color: "text-chrome",
})

const BODY = Object.freeze({
    size: 13,
    weight: "regular",
    lineHeight: 20,
    color: "text-muted",
    wrap: true,
    w: "full",
})

function fieldGroup(label, editor, props) {
    return ui.col({ w: "full", gap: 8 }, [
        ui.text(label, LABEL),
        ui.field({
            editor,
            label,
            w: "full",
            // 任务备注等多行控件不能继承单行框的字符串尺寸，否则宿主会中断绘制。
            ...(props.multiline ? {} : { size: "large" }),
            ...props,
        }),
    ])
}

function errorLine(message) {
    if (!message) return null
    return ui.col(
        {
            key: "valimart-dialog-error",
            w: "full",
            fill: "status-danger-bg",
            radius: 8,
            pad: 10,
            gap: 6,
            role: "alert",
        },
        [
            ui.row({ w: "full", gap: 8, align: "start" }, [
                ui.icon("warning", { size: 15, color: "status-danger" }),
                ui.text(message, {
                    size: 12,
                    weight: "regular",
                    lineHeight: 18,
                    color: "text-base",
                    wrap: true,
                    grow: 1,
                }),
            ]),
        ],
    )
}

view.login = function (env) {
    const { I18n, state, actions, editors } = env
    const status = state.status
    const children = [
        ui.text(I18n.T("login.description"), BODY),
        ...(status && status.gatewayOrigin
            ? [
                  ui.row({ w: "full", gap: 8, align: "center" }, [
                      ui.icon("server", { size: 14, color: "icon-weak" }),
                      ui.text(status.gatewayOrigin, {
                          size: 12,
                          weight: "regular",
                          lineHeight: 18,
                          color: "text-weak",
                          mono: true,
                          wrap: true,
                          grow: 1,
                      }),
                  ]),
              ]
            : []),
        fieldGroup(I18n.T("field.account"), editors.account, {
            key: "valimart-login-account",
            placeholder: I18n.T("placeholder.account"),
            invalid: Boolean(state.loginError),
            disabled: state.pending === "login",
        }),
        fieldGroup(I18n.T("field.password"), editors.password, {
            key: "valimart-login-password",
            placeholder: I18n.T("placeholder.password"),
            secure: true,
            invalid: Boolean(state.loginError),
            disabled: state.pending === "login",
        }),
        ...(state.loginError ? [errorLine(state.loginError)] : []),
    ]
    const footer = ui.row({ w: "full", gap: 8, align: "center", wrap: true }, [
        ui.spacer(),
        ui.button({
            key: "valimart-login-cancel",
            text: I18n.T("action.cancel"),
            variant: "ghost",
            disabled: state.pending === "login",
            onPress: () => actions.closeLogin(),
        }),
        ui.button({
            key: "valimart-login-submit",
            text: I18n.T("action.signIn"),
            icon: "lock",
            variant: "contrast",
            disabled: state.pending === "login" || editors.account.Text().trim() === "" || editors.password.Text() === "",
            loading: state.pending === "login",
            onPress: () => actions.submitLogin(),
        }),
    ])
    return ui.col({ key: "valimart-login-dialog", w: "full", h: 368 }, [
        ui.dialogHeader({
            title: I18n.T("login.title"),
            closeLabel: I18n.T("action.close"),
        }),
        ui.col({ key: "valimart-login-body", w: "full", px: 16, pb: 14, gap: 14 }, children),
        ui.row({ w: "full", px: 16, pb: 14 }, [footer]),
    ])
}

function visibleTaskFields(form) {
    return machine.asArray(form && form.fields).filter(
        (field) => field && typeof field.name === "string" && field.type !== "hidden",
    )
}

view.taskAction = function (env) {
    const { I18n, state, actions, editors } = env
    const current = state.taskAction
    if (!current || !current.form) return null
    const fields = visibleTaskFields(current.form)
    const children = []
    const values = current.values || {}
    fields.forEach((field, index) => {
        const name = field.name
        const label = machine.text(field.label || field.name, field.name)
        const value = values[name] ?? ""
        const editor = editors.taskFields[index]
        const invalid = current.invalidField === name
        if (field.type === "checkbox") {
            children.push(
                ui.col({ w: "full", gap: 4 }, [
                    ui.checkbox({
                        key: `valimart-task-check-${name}`,
                        text: label,
                        description: field.required ? I18n.T("tasks.form.required") : undefined,
                        checked: value === "1",
                        disabled: current.submitting,
                        surface: "base",
                        onChange: (event) => actions.setTaskField(name, event.checked === true ? "1" : ""),
                    }),
                    ...(invalid
                        ? [
                              ui.text(I18n.T("tasks.form.requiredField", { field: label }), {
                                  size: 11,
                                  weight: "regular",
                                  lineHeight: 16,
                                  color: "status-danger",
                              }),
                          ]
                        : []),
                ]),
            )
            return
        }
        if (field.type === "select") {
            const options = machine.asArray(field.options).map((option, optionIndex) => ({
                value: machine.text(option && option.value, String(optionIndex)),
                label: machine.text(option && option.label, machine.text(option && option.value, "")),
            }))
            children.push(
                ui.col({ w: "full", gap: 8 }, [
                    ui.text(label, LABEL),
                    ui.select({
                        key: `valimart-task-select-${name}`,
                        label,
                        value: String(value),
                        options,
                        disabled: current.submitting,
                        w: "full",
                        onChange: (event) => actions.setTaskField(name, event.value || ""),
                    }),
                    ...(invalid
                        ? [
                              ui.text(I18n.T("tasks.form.requiredField", { field: label }), {
                                  size: 11,
                                  weight: "regular",
                                  lineHeight: 16,
                                  color: "status-danger",
                              }),
                          ]
                        : []),
                ]),
            )
            return
        }
        const multiline = field.type === "textarea" || field.type === "multiline" || Number(field.rows || 0) > 1
        const numeric = field.type === "number"
        children.push(
            fieldGroup(label, editor, {
                key: `valimart-task-field-${name}`,
                placeholder: numeric
                    ? I18n.T("placeholder.number")
                    : field.maxLength
                      ? I18n.T("placeholder.maxLength", { max: field.maxLength })
                      : label,
                multiline,
                disabled: current.submitting || field.readOnly === true,
                invalid,
                mono: numeric,
                onSubmit: multiline ? undefined : () => actions.submitTaskAction(),
            }),
        )
        if (invalid || (field.maxLength && [...String(value)].length > Number(field.maxLength))) {
            children.push(
                ui.text(
                    invalid ? I18n.T("tasks.form.requiredField", { field: label }) : I18n.T("tasks.form.tooLong", { field: label, max: field.maxLength }),
                    {
                        key: `valimart-task-field-error-${name}`,
                        size: 11,
                        weight: "regular",
                        lineHeight: 16,
                        color: "status-danger",
                        wrap: true,
                        w: "full",
                        mt: -4,
                    },
                ),
            )
        }
    })
    if (children.length === 0) {
        children.push(ui.text(I18n.T("tasks.form.noFields"), BODY))
    }
    if (current.error) children.push(errorLine(current.error))
    const submitText = current.submitting ? I18n.T("tasks.form.submitting") : I18n.T("tasks.form.submit")
    // 内容自适应的弹窗无法给 grow 滚动区分配高度，导致只露出第一个标签。
    const height = fields.reduce((sum, field) => sum + (field.type === "textarea" || field.type === "multiline" ? 110 : 76), 24)
    return ui.col({ key: "valimart-task-dialog", w: "full", gap: 0 }, [
        ui.dialogHeader({
            title: machine.text(current.form.label, I18n.T("tasks.form.fallbackTitle")),
            description: I18n.T("tasks.form.description", { id: String(current.taskId) }),
            closeLabel: I18n.T("action.close"),
        }),
        ui.col(
            {
                key: "valimart-task-form-body",
                w: "full",
                h: Math.min(390, height + (current.error ? 76 : 0)),
                shrink: true,
                scrollY: true,
                px: 16,
                pb: 12,
                gap: 14,
            },
            children,
        ),
        ui.row(
            {
                key: "valimart-task-form-footer",
                w: "full",
                px: 16,
                pb: 14,
                pt: 10,
                gap: 8,
                align: "center",
                wrap: true,
            },
            [
                ui.spacer(),
                ui.button({
                    key: "valimart-task-cancel",
                    text: I18n.T("action.cancel"),
                    variant: "ghost",
                    disabled: current.submitting,
                    onPress: () => actions.closeTaskForm(),
                }),
                ui.button({
                    key: "valimart-task-submit",
                    text: submitText,
                    icon: "check",
                    variant: "contrast",
                    disabled: current.submitting,
                    loading: current.submitting,
                    onPress: () => actions.submitTaskAction(),
                }),
            ],
        ),
    ])
}

view.taskBind = function (env) {
    const { I18n, state, actions, editors } = env
    return ui.col({ key: "valimart-bind-dialog", w: "full", h: 340 }, [
        ui.dialogHeader({
            title: I18n.T("tasks.bindDialogTitle"),
            description: I18n.T("tasks.bindDialogDescription"),
            closeLabel: I18n.T("action.close"),
        }),
        ui.col({ key: "valimart-bind-body", w: "full", px: 16, pb: 14, gap: 14 }, [
            fieldGroup(I18n.T("field.account"), editors.bindingAccount, {
                key: "valimart-bind-account",
                placeholder: I18n.T("placeholder.account"),
                disabled: state.pending === "bind",
                invalid: Boolean(state.bindingError),
            }),
            fieldGroup(I18n.T("field.password"), editors.bindingPassword, {
                key: "valimart-bind-password",
                placeholder: I18n.T("placeholder.password"),
                secure: true,
                disabled: state.pending === "bind",
                invalid: Boolean(state.bindingError),
            }),
            ...(state.bindingError ? [errorLine(state.bindingError)] : []),
        ]),
        ui.row({ w: "full", px: 16, pb: 14, gap: 8, align: "center", wrap: true }, [
            ui.spacer(),
            ui.button({
                key: "valimart-bind-cancel",
                text: I18n.T("action.cancel"),
                variant: "ghost",
                disabled: state.pending === "bind",
                onPress: () => actions.closeBinding(),
            }),
            ui.button({
                key: "valimart-bind-submit",
                text: I18n.T("action.bind"),
                icon: "lock",
                variant: "contrast",
                disabled:
                    state.pending === "bind" ||
                    editors.bindingAccount.Text().trim() === "" ||
                    editors.bindingPassword.Text() === "",
                loading: state.pending === "bind",
                onPress: () => actions.submitBinding(),
            }),
        ]),
    ])
}

module.exports = view
