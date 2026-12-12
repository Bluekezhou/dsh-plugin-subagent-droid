window.__ModuleLoader__.load({
  id: 'dsh-plugin-subagent-droid',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useEffect, useRef, useState } = React;
    const NS = 'dsh-plugin-subagent-droid';
    const REF = 'FACTORY_API_KEY';
    const words = {
      zh: {
        menu: 'CLI 子代理',
        title: 'CLI 子代理',
        intro: 'subagent_cli 支持 Droid、Codex CLI 和 Claude Code，兼容 subagent_droid。后两者使用本机登录，仅限只读分析。调用可能产生费用。此页密钥只用于 Droid。',
        keyTitle: 'Factory API key',
        keyHint: '密钥保存在 DSH 凭据存储中，只在启动 droid 时作为 FACTORY_API_KEY 传给它；页面不会再显示完整密钥。未保存时使用 DSH 启动环境里的 FACTORY_API_KEY。',
        configured: '已配置',
        notConfigured: '未配置',
        source: '来源',
        src_file: 'DSH 凭据存储', src_env: 'DSH 启动环境', 'src_user-env': '用户环境文件', 'src_project-env': '项目环境文件',
        placeholder: '粘贴 fk-… 开头的密钥',
        save: '保存',
        remove: '移除已保存的密钥',
        confirmRemove: '移除 DSH 中保存的 Factory API key 吗？',
        saved: '已保存。下一次调用 Droid 子代理时生效。',
        removed: '已移除。',
        readOnly: '当前凭据来源不可写，无法在这里修改。',
        failed: '操作没有完成：',
        loading: '正在读取…',
        permTitle: 'Droid 默认权限',
        perm: '读取和搜索直接放行；在会话权限为「工作区可写」时，只改工作区内文件也直接放行；完全访问时全部放行。执行命令等其他操作会在 DSH 中请求审批，没人回答时拒绝。父会话本轮已结束时无法发起审批，这类请求会被拒绝。',
      },
      en: {
        menu: 'CLI subagents',
        title: 'CLI subagents',
        intro: 'subagent_cli supports Droid and read-only analysis with Codex CLI or Claude Code via their own local login. Calls may incur charges. The key here is only for Droid; subagent_droid remains available.',
        keyTitle: 'Factory API key',
        keyHint: 'The key is kept in the DSH credential store and passed to droid as FACTORY_API_KEY only when a run starts; this page never shows it again. Without a saved key, FACTORY_API_KEY from the DSH launch environment is used.',
        configured: 'Configured',
        notConfigured: 'Not configured',
        source: 'Source',
        src_file: 'DSH credential store', src_env: 'DSH launch environment', 'src_user-env': 'User environment file', 'src_project-env': 'Project environment file',
        placeholder: 'Paste a key starting with fk-…',
        save: 'Save',
        remove: 'Remove saved key',
        confirmRemove: 'Remove the Factory API key saved in DSH?',
        saved: 'Saved. It applies to the next Droid subagent run.',
        removed: 'Removed.',
        readOnly: 'The current credential source is read-only and cannot be changed here.',
        failed: 'The action did not complete: ',
        loading: 'Loading…',
        permTitle: 'Default Droid permissions',
        perm: 'Reads and searches pass. With the Session in workspace-write mode, edits confined to the workspace pass; with full access everything passes. Commands and other actions ask for DSH approval and are denied when nobody answers. Once the parent turn has ended no approval can be asked, so such requests are denied.',
      },
    };
    const unwrap = (response) => {
      if (response && typeof response === 'object' && 'ok' in response) {
        if (!response.ok) throw new Error(response.error?.message || String(response.error?.code || 'error'));
        return response.value;
      }
      return response;
    };
    return {
      inject: ['slots', 'locale', 'remote', 'remote.credentials'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, words));
        const t = ctx.locale.bind(NS);
        const KNOWN = ['file', 'env', 'user-env', 'project-env'];
        function Panel() {
          const [info, setInfo] = useState(null);
          const [value, setValue] = useState('');
          const [busy, setBusy] = useState(false);
          const [message, setMessage] = useState('');
          const alive = useRef(true);
          const read = async () => {
            try {
              const views = unwrap(await ctx.remote.credentials.describe([REF]));
              if (alive.current) setInfo(views?.[REF] ?? { configured: false, writable: false });
            } catch (error) {
              if (alive.current) setMessage(t('failed') + (error?.message || String(error)));
            }
          };
          useEffect(() => {
            alive.current = true;
            void read();
            const off = ctx.remote.$on?.('credentials/reference-updated', (ref) => { if (ref === REF) void read(); });
            return () => { alive.current = false; if (typeof off === 'function') off(); };
          }, []);
          const run = async (fn, done) => {
            setBusy(true); setMessage('');
            try { unwrap(await fn()); if (alive.current) setMessage(t(done)); await read(); }
            catch (error) { if (alive.current) setMessage(t('failed') + (error?.message || String(error))); }
            finally { if (alive.current) setBusy(false); }
          };
          const onSave = (event) => {
            event.preventDefault();
            const key = value.trim();
            if (!key) return;
            void run(() => ctx.remote.credentials.set(REF, key), 'saved').then(() => { if (alive.current) setValue(''); });
          };
          const onRemove = () => {
            if (!window.confirm(t('confirmRemove'))) return;
            void run(() => ctx.remote.credentials.unset(REF), 'removed');
          };
          const sourceName = info?.source ? (KNOWN.includes(info.source) ? t(`src_${info.source}`) : info.source) : '';
          const status = info === null ? t('loading')
            : info.configured ? `${t('configured')}${sourceName ? ` · ${t('source')}: ${sourceName}` : ''}${info.masked ? ` · ${info.masked}` : ''}`
            : t('notConfigured');
          const writable = info?.writable !== false;
          return h('section', { className: 'sdroid-settings' },
            h('style', null, '.sdroid-settings{max-width:44rem;overflow-wrap:anywhere;font:var(--dsw-font-s-14)}.sdroid-settings h2{font:var(--dsw-font-base-strong-16);margin:0 0 .5rem}.sdroid-settings h3{font:var(--dsw-font-base-strong-14,inherit);font-weight:600;margin:1.25rem 0 .25rem}.sdroid-settings p{margin:.25rem 0 .5rem}.sdroid-settings form{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center}.sdroid-settings input{flex:1 1 16rem;min-width:0;font:inherit;padding:.4rem .5rem}.sdroid-settings button{font:inherit;min-height:2.25rem;padding:0 .9rem}.sdroid-settings .sdroid-muted{opacity:.75}'),
            h('h2', null, t('title')),
            h('p', null, t('intro')),
            h('h3', null, t('keyTitle')),
            h('p', { role: 'status' }, status),
            h('p', { className: 'sdroid-muted' }, t('keyHint')),
            writable
              ? h('form', { onSubmit: onSave },
                h('input', { type: 'password', autoComplete: 'off', spellCheck: false, value, placeholder: t('placeholder'), 'aria-label': t('keyTitle'), disabled: busy, onChange: (e) => setValue(e.target.value) }),
                h('button', { type: 'submit', disabled: busy || value.trim() === '' }, t('save')),
                info?.configured && info?.source === 'file' ? h('button', { type: 'button', disabled: busy, onClick: onRemove }, t('remove')) : null)
              : h('p', null, t('readOnly')),
            message ? h('p', { role: 'alert' }, message) : null,
            h('h3', null, t('permTitle')),
            h('p', { className: 'sdroid-muted' }, t('perm')));
        }
        ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({ name: 'settings.section', id: NS, order: 31, label: () => t('menu') }, Panel)));
      },
    };
  },
});
