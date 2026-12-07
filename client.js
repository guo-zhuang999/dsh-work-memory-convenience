/**
 * dsh-work-memory — browser half (左侧栏入口面板 + 会话内 dock).
 *
 * A) 左侧栏入口（sidebar.panellist + main）：
 *      「工作记忆」面板，管理三个文件夹（规则/无用/skill）地址 + 一键打开。
 * B) 每个会话的输入框上方 dock（conversation.input.dock，scope=session）：
 *      一个「工作对话模式」开关，仅作用于当前会话（sessionId），
 *      样式与 memsearch 的 skill-review dock 相同地挂在对话里、可随时开关。
 *
 *   数据/操作（全部经 webServer 鉴权 HTTP 路由）：
 *   - GET  /work-memory/state?sessionId=…  → { workMode, memoryDir, archiveDir, skillDir }
 *   - POST /work-memory/state  → 会话开关 { sessionId, workMode } | 文件夹 { memoryDir?|archiveDir?|skillDir? }
 *   - POST /work-memory/open   → { which: 'memory'|'archive'|'skills' }
 *
 * client 无 JSX 变换，用 React.createElement；样式用 --dsw-alias-* 主题 token。
 * 通过 window.__ModuleLoader__.load({ id, factory }) 懒注册（CJS 表），导出
 * Cordis client plugin 形状（inject + apply）。
 *
 * @module dsh-work-memory-convenience/client
 */
window.__ModuleLoader__.load({
  id: 'dsh-work-memory-convenience',
  factory: (require) => {
    'use strict'
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    var React = require('react')
    var useState = React.useState
    var useEffect = React.useEffect

    var NS = 'wm'
    var CSS_TAG = 'dsh-work-memory-css'

    var CSS =
      '.wm-root{' +
        '--wm-bg:var(--dsw-alias-bg-layer-1,#1c1f26);' +
        '--wm-bg-2:var(--dsw-alias-bg-layer-2,#242830);' +
        '--wm-border:var(--dsw-alias-border-l1,rgba(148,163,184,.18));' +
        '--wm-text:var(--dsw-alias-label-primary,#e2e8f0);' +
        '--wm-text-2:var(--dsw-alias-label-secondary,#94a3b8);' +
        '--wm-brand:var(--dsw-alias-brand-primary,#3b82f6);' +
        '--wm-success:var(--dsw-alias-state-success-primary,#22c55e);' +
        '--wm-warn:var(--dsw-alias-state-warn-primary,#f59e0b);' +
        '--wm-error:var(--dsw-alias-state-error-primary,#ef4444);' +
        'font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;' +
      '}' +
      '.wm-box{border:1px solid var(--wm-border);border-radius:12px;background:var(--wm-bg);' +
        'color:var(--wm-text);padding:14px 16px;box-sizing:border-box;}' +
      '.wm-title{font-size:14px;font-weight:700;margin-bottom:4px;}' +
      '.wm-sub{font-size:12px;color:var(--wm-text-2);margin-bottom:12px;}' +
      '.wm-row{display:flex;align-items:center;gap:10px;padding:8px 0;border-top:1px solid var(--wm-border);}' +
      '.wm-row-label{font-size:13px;font-weight:600;flex:1;min-width:0;}' +
      '.wm-row-note{font-size:11px;color:var(--wm-text-2);margin-top:2px;}' +
      '.wm-toggle{position:relative;width:40px;height:22px;flex:none;cursor:pointer;border:none;border-radius:999px;' +
        'background:var(--wm-bg-2);border:1px solid var(--wm-border);transition:background .16s ease;padding:0;}' +
      '.wm-toggle.on{background:var(--wm-brand);border-color:var(--wm-brand);}' +
      '.wm-toggle-knob{position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;' +
        'transition:left .16s ease;}' +
      '.wm-toggle.on .wm-toggle-knob{left:20px;}' +
      '.wm-field{margin:10px 0 0;}' +
      '.wm-field-head{display:flex;align-items:center;gap:8px;margin-bottom:4px;}' +
      '.wm-field-caption{font-size:12px;font-weight:600;flex:1;min-width:0;}' +
      '.wm-field-explain{font-size:11px;color:var(--wm-text-2);margin-bottom:4px;}' +
      '.wm-input{width:100%;box-sizing:border-box;background:var(--wm-bg-2);border:1px solid var(--wm-border);' +
        'border-radius:7px;color:var(--wm-text);font-size:12px;padding:6px 9px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;}' +
      '.wm-input:focus{outline:none;border-color:var(--wm-brand);}' +
      '.wm-actions{display:flex;gap:6px;margin-top:6px;align-items:center;}' +
      '.wm-btn{border:1px solid var(--wm-border);background:var(--wm-bg-2);color:var(--wm-text);border-radius:6px;' +
        'padding:4px 11px;font-size:12px;cursor:pointer;font-family:inherit;white-space:nowrap;}' +
      '.wm-btn:hover{border-color:var(--wm-brand);color:var(--wm-brand);}' +
      '.wm-btn.primary{background:var(--wm-brand);border-color:var(--wm-brand);color:#fff;font-weight:600;}' +
      '.wm-btn.primary:hover{filter:brightness(1.1);color:#fff;}' +
      '.wm-btn:disabled{opacity:.55;cursor:default;}' +
      '.wm-toast{margin-top:10px;padding:7px 12px;border-radius:8px;font-size:12px;border:1px solid var(--wm-border);' +
        'background:var(--wm-bg-2);color:var(--wm-text);}' +
      '.wm-toast.ok{border-color:color-mix(in srgb,var(--wm-success) 45%,transparent);color:var(--wm-success);}' +
      '.wm-toast.err{border-color:color-mix(in srgb,var(--wm-error) 45%,transparent);color:var(--wm-error);}' +
      '.wm-hint{margin-top:12px;font-size:11px;color:var(--wm-text-2);line-height:1.5;}' +
      // ---- 会话内 dock（conversation.input.dock）----
      '.wm-dock{display:inline-flex;align-items:center;gap:8px;padding:6px 12px;' +
        'border:1px solid var(--wm-border);border-radius:999px;background:var(--wm-bg);' +
        'font-size:12px;color:var(--wm-text);cursor:default;user-select:none;box-sizing:border-box;}' +
      '.wm-dock:hover{border-color:var(--wm-brand);}' +
      '.wm-dock-label{font-weight:600;white-space:nowrap;}' +
      '.wm-dock-state{font-size:11px;color:var(--wm-text-2);white-space:nowrap;}' +
      '.wm-dock.on{background:color-mix(in srgb,var(--wm-success) 14%,var(--wm-bg));' +
        'border-color:color-mix(in srgb,var(--wm-success) 55%,transparent);}' +
      '.wm-dock.on .wm-dock-state{color:var(--wm-success);font-weight:600;}' +
      '.wm-dock-btn{margin-left:2px;border:1px solid var(--wm-border);background:var(--wm-bg-2);color:var(--wm-text);' +
        'border-radius:6px;padding:3px 10px;font-size:12px;cursor:pointer;font-family:inherit;white-space:nowrap;}' +
      '.wm-dock-btn:hover{border-color:var(--wm-brand);color:var(--wm-brand);}' +
      '.wm-dock-btn:disabled{opacity:.55;cursor:default;}' +
      '.wm-dock-toast{position:absolute;top:calc(100% + 6px);left:0;padding:5px 10px;border-radius:8px;font-size:12px;' +
        'background:var(--wm-bg-2);border:1px solid color-mix(in srgb,var(--wm-success) 45%,transparent);' +
        'color:var(--wm-success);box-shadow:0 4px 16px rgba(0,0,0,.3);white-space:nowrap;z-index:20;}' +
      '.wm-dock-toast.err{border-color:color-mix(in srgb,var(--wm-error) 45%,transparent);color:var(--wm-error);}'

    function ensureCss() {
      if (typeof document === 'undefined') return
      if (document.querySelector('style[data-plugin-css="' + CSS_TAG + '"]')) return
      var tag = document.createElement('style')
      tag.dataset.pluginCss = CSS_TAG
      tag.textContent = CSS
      document.head.appendChild(tag)
    }

    function WorkMemoryPanel() {
      var h = React.createElement
      var state = useState(null)           // { workMode, memoryDir, archiveDir, skillDir }
      var setState = state[1]
      var toast = useState(null)           // { kind, text }
      var setToast = toast[1]
      var busy = useState(null)
      var setBusy = busy[1]

      var load = function () {
        fetch('/work-memory/state')
          .then(function (res) { return res.json().then(function (d) { return { ok: res.ok, d: d } }) })
          .then(function (r) {
            if (!r.ok) throw new Error(r.d.error || 'state load failed')
            setState(r.d)
          })
          .catch(function (err) { setToast({ kind: 'err', text: String(err.message || err) }) })
      }
      useEffect(load, [])

      useEffect(function () {
        if (toast[0] === null) return
        var t = setTimeout(function () { setToast(null) }, 5000)
        return function () { clearTimeout(t) }
      }, [toast[0]])

      var flash = function (kind, text) { setToast({ kind: kind, text: text }) }

      var save = function (patch, okMsg) {
        setBusy(busy[0] || 'save')
        fetch('/work-memory/state', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch),
        })
          .then(function (res) { return res.json().then(function (d) { return { ok: res.ok, d: d } }) })
          .then(function (r) {
            if (!r.ok) throw new Error(r.d.error || 'save failed')
            flash('ok', okMsg || '已保存')
            // 直接用后端返回的最新状态，避免在 Loader 重激活窗口里二次 GET 导致回弹。
            if (r.d.state) {
              setState(r.d.state)
            } else {
              load()
            }
          })
          .catch(function (err) { flash('err', String(err.message || err)) })
          .finally(function () { setBusy(null) })
      }

      var openFolder = function (which) {
        setBusy(busy[0] || 'open')
        fetch('/work-memory/open', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ which: which }),
        })
          .then(function (res) { return res.json().then(function (d) { return { ok: res.ok, d: d } }) })
          .then(function (r) {
            if (!r.ok) throw new Error(r.d.error || 'could not open')
            flash('ok', '已打开目录：' + r.d.path)
          })
          .catch(function (err) { flash('err', String(err.message || err) + ' — 请手动填写路径。') })
          .finally(function () { setBusy(null) })
      }

      var cur = state[0] || {}
      var inputs = [
        { key: 'memoryDir', which: 'memory', label: '持久记忆文件夹（规则层）', explain: '放多个 .md，每条=一条规则/要求/底线；工作对话时读入上下文作为底线约束，收尾时“该记住的”追加进来。' },
        { key: 'archiveDir', which: 'archive', label: '无用文件夹', explain: '工作对话里的一次性问答（解释概念/查天气/查资料）总结后归档到此处；可还原，不真删。' },
        { key: 'skillDir', which: 'skills', label: 'Skill 文件夹', explain: '低频技能沉淀的候选写到这里（不自动安装）；不用的可归档进无用文件夹。' },
      ]

      var fieldNodes = inputs.map(function (f) {
        var value = cur[f.key] || ''
        var dirPlaceholder = '未配置，请填写文件夹绝对路径（如 C:\\Users\\<你>\\work-memory\\rules）'
        return h('div', { className: 'wm-field', key: f.key },
          h('div', { className: 'wm-field-head' },
            h('span', { className: 'wm-field-caption' }, f.label)),
          h('div', { className: 'wm-field-explain' }, f.explain),
          h('input', {
            className: 'wm-input',
            value: value,
            placeholder: dirPlaceholder,
            onChange: function (e) {
              var next = {}
              for (var k in cur) next[k] = cur[k]
              next[f.key] = e.target.value
              setState(next)
            },
          }),
          h('div', { className: 'wm-actions' },
            h('button', {
              className: 'wm-btn primary',
              disabled: busy[0] !== null,
              onClick: function () {
                var p = {}
                p[f.key] = value.trim()
                save(p, '已保存 ' + f.label)
              },
            }, '保存'),
            h('button', {
              className: 'wm-btn',
              disabled: busy[0] !== null || !value.trim(),
              onClick: function () { openFolder(f.which) },
            }, '一键打开'))
        )
      })

      return h('div', { className: 'wm-root' },
        h('div', { className: 'wm-box' },
          h('div', { className: 'wm-title' }, '工作记忆'),
          h('div', { className: 'wm-sub' }, '配置三个工作文件夹。'),
          fieldNodes),
        toast[0] ? h('div', { className: 'wm-toast ' + toast[0].kind }, toast[0].text) : null,
        h('div', { className: 'wm-hint' },
          '工作对话模式开关已移到每个会话输入框上方的「工作」胶囊里（按会话独立，仅作用于当前对话）。'),
      )
    }

    function SidebarIcon() {
      var h = React.createElement
      return h('span', { style: { fontSize: 15, lineHeight: 1 } }, '🧠')
    }

    /**
     * 会话内 dock：挂在每个会话输入框上方。展示并切换「当前会话」的工作模式。
     * props: { sessionId }
     */
    function WorkModeDock(props) {
      var h = React.createElement
      var p = props || {}
      // sessionId 优先取顶层；兜底从 InputZone 的 session 对象取。
      var sessionId = p.sessionId || (p.session && p.session.id) || ''
      var on = useState(false)      // 当前会话开关
      var setOn = on[1]
      var busy = useState(false)    // 防抖/进行中
      var setBusy = busy[1]
      var error = useState(null)
      var setError = error[1]
      var orgBusy = useState(false)   // 一键整理进行中
      var setOrgBusy = orgBusy[1]
      var toast = useState(null)      // 整理完成提示 { text }
      var setToast = toast[1]

      // 载入当前会话开关
      function load() {
        if (!sessionId) { setError('无 sessionId'); return }
        fetch('/work-memory/state?sessionId=' + encodeURIComponent(sessionId))
          .then(function (res) { return res.json().then(function (d) { return { ok: res.ok, d: d } }) })
          .then(function (r) {
            if (!r.ok) throw new Error(r.d.error || 'state load failed')
            setOn(!!r.d.workMode)
          })
          .catch(function (err) { setError(String(err.message || err)) })
      }
      useEffect(load, [sessionId])

      // toast 3 秒后自动消失
      useEffect(function () {
        if (toast[0] === null) return
        var t = setTimeout(function () { setToast(null) }, 3000)
        return function () { clearTimeout(t) }
      }, [toast[0]])

      function toggle() {
        if (!sessionId) { setError('无 sessionId'); return }
        setBusy(true)
        setError(null)
        var target = !on[0]
        fetch('/work-memory/state', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: sessionId, workMode: target }),
        })
          .then(function (res) { return res.json().then(function (d) { return { ok: res.ok, d: d } }) })
          .then(function (r) {
            if (!r.ok) throw new Error(r.d.error || 'toggle failed')
            setOn(!!r.d.sessionWorkMode)
          })
          .catch(function (err) { setError(String(err.message || err)) })
          .finally(function () { setBusy(false) })
      }

      // 一键整理本次会话
      function organize() {
        if (!sessionId) { setError('无 sessionId'); return }
        setOrgBusy(true)
        setError(null)
        setToast(null)
        fetch('/work-memory/organize', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: sessionId }),
        })
          .then(function (res) { return res.json().then(function (d) { return { ok: res.ok, d: d } }) })
          .then(function (r) {
            if (!r.ok) throw new Error(r.d.error || 'organize failed')
            if (r.d.success) {
              setToast({ kind: 'ok', text: '已完毕' + (r.d.message ? '：' + r.d.message : '') })
            } else {
              setToast({ kind: 'err', text: (r.d.message || '整理失败') })
            }
          })
          .catch(function (err) { setToast({ kind: 'err', text: '整理失败：' + String(err.message || err) }) })
          .finally(function () { setOrgBusy(false) })
      }

      return h('div', {
        className: 'wm-dock' + (on[0] ? ' on' : ''),
        style: { position: 'relative' },
        title: '工作对话模式：开启后本会话执行规则注入与会话收尾三分类（仅作用于当前对话）；sessionId=' + sessionId,
      },
        h('span', { className: 'wm-dock-label' }, '工作'),
        h('button', {
          className: 'wm-toggle' + (on[0] ? ' on' : ''),
          onClick: toggle,
          disabled: busy[0] || !sessionId,
          'aria-pressed': on[0],
        }, h('span', { className: 'wm-toggle-knob' })),
        h('span', { className: 'wm-dock-state' }, on[0] ? '已开启' : '已关闭'),
        h('button', {
          className: 'wm-dock-btn',
          disabled: orgBusy[0] || !sessionId,
          onClick: organize,
        }, orgBusy[0] ? '整理中…' : '一键整理'),
        error[0] ? h('span', { className: 'wm-dock-state', style: { color: 'var(--wm-error)' } }, error[0]) : null,
        toast[0] ? h('div', { className: 'wm-dock-toast' + (toast[0].kind === 'err' ? ' err' : '') }, toast[0].text) : null,
      )
    }

    exports.inject = ['slots']

    exports.apply = function apply(ctx) {
      var slots = ctx.get('slots')
      if (slots === undefined) return
      ensureCss()
      // 左侧栏入口图标
      slots.inject('sidebar.panellist', function () {
        return slots.register(
          { name: 'sidebar.panellist', id: 'work-memory', order: 50, label: '工作记忆' },
          function () { return React.createElement(SidebarIcon) },
        )
      })
      // 该入口被选中时显示的中央面板（main slot 以入口 id 为 key）
      slots.inject('main', function () {
        return slots.register(
          { name: 'main', key: 'work-memory' },
          function () { return React.createElement(WorkMemoryPanel) },
        )
      })
      // 会话内 dock：每个会话输入框上方一个「工作」开关（scope=session，独立于其它会话）
      slots.inject('conversation.input.dock', function () {
        return slots.register(
          { name: 'conversation.input.dock', id: 'work-mode', order: 30 },
          function (props) { return React.createElement(WorkModeDock, { sessionId: props && props.sessionId }) },
        )
      })
    }

    return module.exports
  },
})
