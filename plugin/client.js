/**
 * dsh-unseal — Web Client half.
 *
 * A compact chip in the composer toolbar (`conversation.input.right`, between
 * fast-mode order 70 and task-control stop order 80) that opens an upward
 * dropdown menu:
 *
 *   当前工作区状态：● Medium
 *   运行模式：✓ 强制 Low / 自动 / 强制 Medium
 *   权限修改中，2/3
 *
 * Hand-written CommonJS factory for the DSH browser module loader; no bundler,
 * no JSX, no runtime dependency beyond React.
 */
window.__ModuleLoader__.load({
  id: 'dsh-unseal',
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;

    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useRef, useState } = React;

    const PLUGIN_ID = 'dsh-unseal';
    const STATUS_URL = '/dsh-unseal/status';
    const MODE_URL = '/dsh-unseal/mode';
    const BLOCK_URL = '/dsh-unseal/block-builtin';
    const POLL_MS = 800;
    const STYLE_ID = 'dsh-unseal/menu.css';

    const MODES = [
      { value: 'force-low', label: '强制 low', desc: '始终 low' },
      { value: 'auto', label: '自动', desc: '活动时 low，停止后 med' },
      { value: 'force-medium', label: '强制 med', desc: '始终 med' },
    ];

    const CSS = `
.dsu-chip{position:relative;display:inline-flex;align-items:center;flex:none;min-width:0}
.dsu-trigger{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 7px;border:0;border-radius:8px;
  background:transparent;color:var(--dsw-alias-label-secondary,#6b7280);font:inherit;font-size:12px;line-height:16px;
  cursor:pointer;white-space:nowrap;box-sizing:border-box;transition:background .12s ease,color .12s ease}
.dsu-trigger:hover,.dsu-trigger[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));
  color:var(--dsw-alias-label-primary,#1f2937)}
.dsu-trigger:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4d6bfe);outline-offset:1px}
.dsu-trigger:disabled{cursor:default;opacity:.6}
.dsu-dot{display:inline-block;flex:none;width:7px;height:7px;border-radius:50%;background:var(--dsu-tone,#9ca3af);
  box-shadow:0 0 0 2px color-mix(in srgb,var(--dsu-tone,#9ca3af) 22%,transparent)}
.dsu-dot[data-tone="medium"]{--dsu-tone:var(--dsw-alias-state-success-primary,#15803d)}
.dsu-dot[data-tone="low"]{--dsu-tone:var(--dsw-alias-state-warning-primary,#d97706)}
.dsu-dot[data-tone="unknown"]{--dsu-tone:var(--dsw-alias-label-tertiary,#9ca3af)}
.dsu-trigger-label{font-weight:500;font-variant-numeric:tabular-nums}
.dsu-caret{font-size:10px;line-height:1;opacity:.75;margin-left:1px}
.dsu-panel{position:absolute;bottom:calc(100% + 8px);right:0;z-index:80;width:max-content;min-width:196px;max-width:min(300px,86vw);
  padding:8px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.28));border-radius:12px;
  background:var(--dsw-alias-bg-layer-1,#ffffff);color:var(--dsw-alias-label-primary,#1f2937);
  box-shadow:0 10px 30px rgba(0,0,0,.18),0 2px 8px rgba(0,0,0,.08);font-size:12px;line-height:18px;
  box-sizing:border-box;text-align:left}
.dsu-status-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:2px 4px 6px}
.dsu-muted{color:var(--dsw-alias-label-secondary,#6b7280);white-space:nowrap}
.dsu-status-value{display:inline-flex;align-items:center;gap:6px;font-weight:600;white-space:nowrap}
.dsu-status-value[data-tone="medium"]{color:var(--dsw-alias-state-success-primary,#15803d)}
.dsu-status-value[data-tone="low"]{color:var(--dsw-alias-state-warning-primary,#b45309)}
.dsu-status-value[data-tone="unknown"]{color:var(--dsw-alias-label-tertiary,#6b7280)}
.dsu-badge{margin-left:auto;padding:0 6px;border-radius:999px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1));
  color:var(--dsw-alias-label-secondary,#6b7280);font-size:11px;line-height:18px;white-space:nowrap}
.dsu-divider{height:1px;margin:4px 0 8px;background:var(--dsw-alias-border-l1,rgba(127,127,127,.18))}
.dsu-section-label{padding:0 4px 4px;color:var(--dsw-alias-label-secondary,#6b7280);font-size:11px}
.dsu-options{display:flex;flex-direction:column;gap:2px}
.dsu-option{display:flex;align-items:flex-start;gap:8px;width:100%;padding:6px 8px;margin:0;border:0;border-radius:8px;
  background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;box-sizing:border-box}
.dsu-option:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}
.dsu-option:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4d6bfe);outline-offset:-2px}
.dsu-option:disabled{cursor:default;opacity:.6}
.dsu-option.is-active{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1))}
.dsu-check{flex:none;width:14px;color:var(--dsw-alias-brand-primary,#4d6bfe);font-weight:700;text-align:center;line-height:18px}
.dsu-option-body{display:flex;flex-direction:column;min-width:0}
.dsu-option-label{font-weight:600;color:var(--dsw-alias-label-primary,#1f2937);line-height:18px;white-space:nowrap}
.dsu-option-desc{color:var(--dsw-alias-label-tertiary,#6b7280);font-size:11px;line-height:15px;white-space:nowrap}
.dsu-toggle{display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;padding:6px 8px;margin:0;
  border:0;border-radius:8px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;box-sizing:border-box}
.dsu-toggle:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}
.dsu-toggle:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4d6bfe);outline-offset:-2px}
.dsu-toggle:disabled{cursor:default;opacity:.6}
.dsu-toggle-body{display:flex;flex-direction:column;min-width:0}
.dsu-switch{position:relative;flex:none;width:28px;height:16px;border-radius:999px;background:var(--dsw-alias-border-l2,rgba(127,127,127,.35));
  transition:background .15s ease}
.dsu-switch[data-on="true"]{background:var(--dsw-alias-brand-primary,#4d6bfe)}
.dsu-switch::after{content:"";position:absolute;top:2px;left:2px;width:12px;height:12px;border-radius:50%;background:#fff;
  box-shadow:0 1px 2px rgba(0,0,0,.25);transition:transform .15s ease}
.dsu-switch[data-on="true"]::after{transform:translateX(12px)}
.dsu-progress{display:flex;align-items:center;gap:6px;margin-top:8px;padding:6px 8px;border-radius:8px;
  background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08));color:var(--dsw-alias-label-secondary,#4b5563);
  font-variant-numeric:tabular-nums}
.dsu-spinner{flex:none;width:10px;height:10px;border-radius:50%;border:2px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 25%,transparent);
  border-top-color:var(--dsw-alias-brand-primary,#4d6bfe);animation:dsu-spin .8s linear infinite}
@keyframes dsu-spin{to{transform:rotate(360deg)}}
.dsu-error{margin-top:8px;padding:4px 8px;color:var(--dsw-alias-state-error-primary,#dc2626);word-break:break-word}
.dsu-workspace{margin-top:8px;padding:4px 8px 0;border-top:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.15));
  color:var(--dsw-alias-label-tertiary,#6b7280);font-size:11px;line-height:15px;overflow:hidden;text-overflow:ellipsis;
  white-space:nowrap;max-width:280px}
@media (prefers-reduced-motion:reduce){.dsu-spinner{animation:none}}
`;

    function installStyles() {
      if (typeof document === 'undefined' || !document.head) return () => {};
      if (document.querySelector(`style[data-dsh-unseal-css="${STYLE_ID}"]`) !== null) return () => {};
      const tag = document.createElement('style');
      tag.setAttribute('data-dsh-unseal-css', STYLE_ID);
      tag.textContent = CSS;
      document.head.appendChild(tag);
      return () => tag.remove();
    }

    function sessionIdOf(props) {
      const fromSnapshot = props && props.session && typeof props.session === 'object'
        ? props.session.sessionId
        : undefined;
      if (typeof fromSnapshot === 'string' && fromSnapshot.length > 0) return fromSnapshot;
      if (typeof props?.unsealSessionId === 'string' && props.unsealSessionId.length > 0) return props.unsealSessionId;
      if (typeof props?.sessionId === 'string' && props.sessionId.length > 0) return props.sessionId;
      return '';
    }

    function labelText(label) {
      if (label === 'low') return 'low';
      if (label === 'medium') return 'med';
      return '未知';
    }

    function labelTone(label) {
      if (label === 'low') return 'low';
      if (label === 'medium') return 'medium';
      return 'unknown';
    }

    // Compact trigger label only (expanded menu keeps full wording):
    //   FL = force low, AL = auto low, AM = auto med, FM = force med.
    function modeAbbr(mode, label) {
      if (mode === 'force-low') return 'FL';
      if (mode === 'force-medium') return 'FM';
      if (mode === 'auto') {
        if (label === 'low') return 'AL';
        if (label === 'medium') return 'AM';
        return 'A?';
      }
      return '--';
    }

    function UnsealMenu(props) {
      const sessionId = sessionIdOf(props);
      const mounted = useRef(true);
      const inflight = useRef(false);
      const activeSession = useRef(sessionId);
      const rootRef = useRef(null);
      const triggerRef = useRef(null);
      activeSession.current = sessionId;
      const [status, setStatus] = useState(null);
      const [error, setError] = useState(null);
      const [busyMode, setBusyMode] = useState(null);
      const [blockBusy, setBlockBusy] = useState(false);
      const [open, setOpen] = useState(false);

      useEffect(() => {
        mounted.current = true;
        return () => {
          mounted.current = false;
        };
      }, []);

      const applyResponse = useCallback((response, data) => {
        if (!mounted.current) return;
        if (!response.ok || !data || data.ok !== true) {
          setError((data && data.error) || `HTTP ${response.status}`);
          return;
        }
        setStatus(data);
        setError(null);
      }, []);

      const refresh = useCallback(async () => {
        if (sessionId === '' || inflight.current) return;
        inflight.current = true;
        try {
          const url = `${STATUS_URL}?sessionId=${encodeURIComponent(sessionId)}`;
          const response = await fetch(url, {
            method: 'GET',
            headers: { accept: 'application/json' },
            cache: 'no-store',
          });
          let data = null;
          try {
            data = await response.json();
          } catch {
            data = null;
          }
          if (activeSession.current !== sessionId) return;
          applyResponse(response, data);
        } catch (failure) {
          if (mounted.current && activeSession.current === sessionId) {
            setError(String((failure && failure.message) || failure));
          }
        } finally {
          inflight.current = false;
        }
      }, [sessionId, applyResponse]);

      useEffect(() => {
        if (sessionId === '') {
          setStatus(null);
          setError(null);
          setOpen(false);
          return undefined;
        }
        setStatus(null);
        setError(null);
        void refresh();
        const timer = setInterval(() => {
          void refresh();
        }, POLL_MS);
        return () => {
          clearInterval(timer);
        };
      }, [sessionId, refresh]);

      useEffect(() => {
        if (!open || typeof document === 'undefined') return undefined;
        const onPointerDown = (event) => {
          if (rootRef.current && !rootRef.current.contains(event.target)) setOpen(false);
        };
        const onKeyDown = (event) => {
          if (event.key === 'Escape') {
            setOpen(false);
            try { triggerRef.current?.focus?.(); } catch { /* ignore */ }
          }
        };
        document.addEventListener('pointerdown', onPointerDown, true);
        document.addEventListener('keydown', onKeyDown, true);
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true);
          document.removeEventListener('keydown', onKeyDown, true);
        };
      }, [open]);

      const changeMode = useCallback(async (mode) => {
        if (sessionId === '' || busyMode !== null) return;
        setBusyMode(mode);
        try {
          const response = await fetch(MODE_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ sessionId, mode }),
          });
          let data = null;
          try {
            data = await response.json();
          } catch {
            data = null;
          }
          if (activeSession.current !== sessionId || !mounted.current) return;
          applyResponse(response, data);
          if (response.ok && data && data.ok === true) void refresh();
        } catch (failure) {
          if (mounted.current && activeSession.current === sessionId) {
            setError(String((failure && failure.message) || failure));
          }
        } finally {
          if (mounted.current) setBusyMode(null);
        }
      }, [sessionId, busyMode, applyResponse, refresh]);

      const changeBlockBuiltin = useCallback(async (enabled) => {
        if (sessionId === '' || blockBusy || busyMode !== null) return;
        setBlockBusy(true);
        try {
          const response = await fetch(BLOCK_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ sessionId, enabled }),
          });
          let data = null;
          try {
            data = await response.json();
          } catch {
            data = null;
          }
          if (activeSession.current !== sessionId || !mounted.current) return;
          applyResponse(response, data);
          if (response.ok && data && data.ok === true) void refresh();
        } catch (failure) {
          if (mounted.current && activeSession.current === sessionId) {
            setError(String((failure && failure.message) || failure));
          }
        } finally {
          if (mounted.current) setBlockBusy(false);
        }
      }, [sessionId, blockBusy, busyMode, applyResponse, refresh]);

      if (sessionId === '') return null;

      const supported = status === null ? true : status.supported !== false;
      const label = supported ? (status && status.label) || 'unknown' : 'unknown';
      const tone = labelTone(label);
      const mode = (status && status.mode) || 'auto';
      const blockBuiltin = !(status && status.blockBuiltin === false);
      const activeAgents = status && Number.isFinite(status.activeAgents) ? status.activeAgents : 0;
      const workspacePath = status && typeof status.workspacePath === 'string' ? status.workspacePath : '';
      const workspaceName = status && typeof status.workspaceName === 'string' && status.workspaceName !== ''
        ? status.workspaceName
        : workspacePath;
      const hostProgress = status && status.progress && typeof status.progress === 'object' ? status.progress : null;
      const hostProgressActive = !!(hostProgress && hostProgress.active === true);
      const progressVisible = busyMode !== null || hostProgressActive;
      const finished = hostProgressActive && Number.isFinite(hostProgress.finished) ? hostProgress.finished : 0;
      const total = hostProgressActive && Number.isFinite(hostProgress.total) && hostProgress.total > 0
        ? hostProgress.total
        : 1;
      const progressText = progressVisible ? `权限修改中，${finished}/${total}` : null;
      const triggerTitle = supported
        ? `工作区完整性：${labelText(label)} · 运行模式：${MODES.find((item) => item.value === mode)?.label || '自动'}`
        : 'dsh-unseal：当前平台不支持';
      const triggerAbbr = supported ? modeAbbr(mode, label) : '--';

      return h(
        'div',
        {
          ref: rootRef,
          className: 'dsu-chip',
          'data-dsh-unseal': '',
          'data-label': label,
          'data-mode': mode,
          'data-open': open ? 'true' : 'false',
        },
        h(
          'button',
          {
            ref: triggerRef,
            type: 'button',
            className: 'dsu-trigger',
            'data-dsh-unseal-trigger': '',
            'aria-haspopup': 'menu',
            'aria-expanded': open,
            title: triggerTitle,
            onClick: () => setOpen((value) => !value),
          },
          h('span', { className: 'dsu-dot', 'data-tone': tone, 'aria-hidden': 'true' }),
          h('span', { className: 'dsu-trigger-label', 'data-dsh-unseal-trigger-label': '', 'data-dsh-unseal-abbr': triggerAbbr }, triggerAbbr),
          h('span', { className: 'dsu-caret', 'aria-hidden': 'true' }, '▾'),
        ),
        open
          ? h(
            'div',
            {
              className: 'dsu-panel',
              role: 'menu',
              'data-dsh-unseal-menu': '',
              'aria-label': '工作区完整性权限',
            },
            h(
              'div',
              { className: 'dsu-status-row' },
              h('span', { className: 'dsu-muted' }, '当前工作区状态：'),
              h(
                'span',
                { className: 'dsu-status-value', 'data-dsh-unseal-label': label, 'data-tone': tone },
                h('span', { className: 'dsu-dot', 'data-tone': tone, 'aria-hidden': 'true' }),
                supported ? labelText(label) : '不支持',
              ),
              activeAgents > 0
                ? h('span', { className: 'dsu-badge', 'data-dsh-unseal-agents': String(activeAgents) }, `活动 agent ${activeAgents}`)
                : null,
            ),
            h('div', { className: 'dsu-divider' }),
            h('div', { className: 'dsu-section-label' }, '运行模式：'),
            h(
              'div',
              { className: 'dsu-options', role: 'group', 'aria-label': '运行模式' },
              MODES.map((item) => {
                const active = mode === item.value;
                const disabled = busyMode !== null || blockBusy || !supported;
                return h(
                  'button',
                  {
                    key: item.value,
                    type: 'button',
                    role: 'menuitemradio',
                    'aria-checked': active,
                    'data-dsh-unseal-mode': item.value,
                    disabled,
                    className: `dsu-option${active ? ' is-active' : ''}`,
                    onClick: () => { void changeMode(item.value); },
                  },
                  h('span', { className: 'dsu-check', 'aria-hidden': 'true' }, active ? '✓' : ''),
                  h(
                    'span',
                    { className: 'dsu-option-body' },
                    h('span', { className: 'dsu-option-label' }, busyMode === item.value ? `${item.label}…` : item.label),
                    h('span', { className: 'dsu-option-desc' }, item.desc),
                  ),
                );
              }),
            ),
            h('div', { className: 'dsu-divider' }),
            h(
              'button',
              {
                type: 'button',
                role: 'switch',
                'aria-checked': blockBuiltin,
                'data-dsh-unseal-block-builtin': blockBuiltin ? 'on' : 'off',
                className: 'dsu-toggle',
                disabled: blockBusy || busyMode !== null || !supported,
                title: '开启后：内置权限预设（如「工作区内修改」）试图写入 low 时，自动按当前运行模式恢复标签；关闭后允许内置预设写入 low。',
                onClick: () => { void changeBlockBuiltin(!blockBuiltin); },
              },
              h(
                'span',
                { className: 'dsu-toggle-body' },
                h('span', { className: 'dsu-option-label' }, blockBusy ? '阻止内置标签添加…' : '阻止内置标签添加'),
                h(
                  'span',
                  { className: 'dsu-option-desc' },
                  blockBuiltin ? '已开启 · 自动清理内置 low' : '已关闭 · 允许内置 low',
                ),
              ),
              h('span', { className: 'dsu-switch', 'data-on': blockBuiltin ? 'true' : 'false', 'aria-hidden': 'true' }),
            ),
            progressText
              ? h(
                'div',
                {
                  className: 'dsu-progress',
                  'data-dsh-unseal-progress': '',
                  role: 'status',
                  title: '按工作区任务计数：icacls 一次处理整个工作区，不是文件数',
                },
                h('span', { className: 'dsu-spinner', 'aria-hidden': 'true' }),
                h('span', { 'data-dsh-unseal-progress-text': '' }, progressText),
              )
              : null,
            error
              ? h('div', { className: 'dsu-error', 'data-dsh-unseal-error': '' }, error)
              : null,
            workspacePath
              ? h('div', { className: 'dsu-workspace', title: workspacePath, 'data-dsh-unseal-workspace': '' }, workspaceName)
              : null,
          )
          : null,
      );
    }

    function apply(ctx) {
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => installStyles(), 'dsh-unseal: menu styles');
      } else {
        installStyles();
      }
      ctx.slots.inject('conversation.input.right', () => ctx.slots.register(
        {
          name: 'conversation.input.right',
          id: 'dsh-unseal',
          // fast-mode chip is 70, task-control stop button is 80: sit between them.
          order: 75,
          inject: (sessionId) => ({ unsealSessionId: sessionId }),
        },
        UnsealMenu,
      ));
    }

    exports.name = PLUGIN_ID;
    exports.inject = ['slots'];
    exports.apply = apply;
    exports.UnsealMenu = UnsealMenu;
    exports.UnsealPanel = UnsealMenu;
    exports.__modeAbbr = modeAbbr;
    return module.exports;
  },
});
