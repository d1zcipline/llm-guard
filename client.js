window.__ModuleLoader__.load({
  id: 'llm-guard',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useSyncExternalStore } = React;

    const en = {
      title: 'LLM guard',
      intro: 'Local reverse proxy that masks secrets in outgoing LLM requests and restores them in responses (SSE and tool-call arguments included).',
      setupTitle: 'Setup',
      step1: '1. Install: Plugins → Add plugin → this package directory. DSH writes the profile itself.',
      step2: '2. Config: copy config.example.json to config.json in the package (or set the path below). Keep the default upstreams or set your gateway.',
      step3: '3. Routes: Settings → Models → provider → Edit → Advanced settings → Base URL: Anthropic protocol → http://127.0.0.1:<port>, OpenAI-compatible (api openai-completions) → http://127.0.0.1:<port>/v1. OAuth routes are not proxied.',
      step4: '4. Verify: make health (liveness), make doctor (full diagnosis), make canary (proves masking without API keys).',
      copyHint: 'Copy a Base URL and paste it into the provider route (enter the port from config.json; 8787 by default):',
      portLabel: 'Port',
      copyAnthropic: 'Copy Anthropic URL',
      copyOpenai: 'Copy OpenAI-compatible URL',
      copied: 'Copied.',
      copyManual: 'Clipboard is unavailable; select the URL manually.',
      warnTitle: 'Keep in mind',
      warn1: 'Plugin off + route overrides left in place = requests fail (fail-closed). Keep a manual instance (make start) or remove the overrides.',
      warn2: 'Config changes need a proxy restart; the vault is cleared and old placeholders are not restored.',
      warn3: 'Best-effort protection: passthrough (/v1/files*, /v1/tools/*), encoded and paraphrased secrets are not covered.',
      agentNote: 'The agent has the llm_guard tool (status / doctor / init-config / apply-overrides / remove-overrides) and the llm-guard-setup skill.',
      cfgTitle: 'Config file',
      cfgLabel: 'configPath',
      cfgHint: 'Path to config.json; relative paths resolve from the package directory. Empty = package default. Saved in place; the proxy picks it up on the next plugin activation (toggle in Plugins).',
      save: 'Save',
      clear: 'Reset to default',
      saved: 'Saved.',
      refused: 'Write refused by the Host; the previous value stands.',
      unavailable: 'The settings form is unavailable in this profile.',
      loading: 'Loading…',
      liveTitle: 'Live status',
      liveChecking: 'Checking the local guard…',
      liveUp: 'Guard is running',
      liveDown: 'Guard is unreachable on this port',
      liveHint: 'Public health only (mode/version); no token or secret values.',
    };
    const ru = {
      title: 'LLM guard',
      intro: 'Локальный reverse-прокси: маскирует секреты в исходящих запросах к LLM и восстанавливает их в ответах (включая SSE и аргументы tool-call).',
      setupTitle: 'Настройка',
      step1: '1. Установка: Плагины → Добавить плагин → директория этого пакета. DSH сам пишет профиль.',
      step2: '2. Конфиг: скопируйте config.example.json в config.json в каталоге пакета (или задайте путь ниже). Оставьте дефолтные upstreams или укажите свой шлюз.',
      step3: '3. Маршруты: Настройки → Модели → провайдер → Изменить → Дополнительные настройки → Базовый URL: протокол Anthropic → http://127.0.0.1:<port>, OpenAI-совместимый (api openai-completions) → http://127.0.0.1:<port>/v1. OAuth-маршруты через прокси не идут.',
      step4: '4. Проверка: make health («жив»), make doctor (полный диагноз), make canary (доказывает маскирование без ключей).',
      copyHint: 'Скопируйте Base URL и вставьте в маршрут провайдера (укажите порт из config.json; по умолчанию 8787):',
      portLabel: 'Порт',
      copyAnthropic: 'Копировать Anthropic URL',
      copyOpenai: 'Копировать OpenAI URL',
      copied: 'Скопировано.',
      copyManual: 'Буфер обмена недоступен; выделите URL вручную.',
      warnTitle: 'Важно',
      warn1: 'Выключенный плагин + оставленные override маршрутов = запросы падают (fail-closed). Держите ручной экземпляр (make start) или уберите override.',
      warn2: 'Смена конфига требует рестарта прокси; vault очищается, старые placeholder\'ы не восстановятся.',
      warn3: 'Защита best-effort: passthrough (/v1/files*, /v1/tools/*), кодированные и пересказанные секреты не покрыты.',
      agentNote: 'Агенту доступны инструмент llm_guard (status / doctor / init-config / apply-overrides / remove-overrides) и skill llm-guard-setup.',
      cfgTitle: 'Файл конфига',
      cfgLabel: 'configPath',
      cfgHint: 'Путь к config.json; относительные пути резолвятся от каталога пакета. Пусто = дефолт пакета. Сохраняется на месте; прокси подхватит при следующей активации плагина (тумблер в Plugins).',
      save: 'Сохранить',
      clear: 'Сбросить к дефолту',
      saved: 'Сохранено.',
      refused: 'Host отклонил запись; прежнее значение сохранено.',
      unavailable: 'Форма настроек недоступна в этом профиле.',
      loading: 'Загрузка…',
      liveTitle: 'Статус',
      liveChecking: 'Проверяю локальный guard…',
      liveUp: 'Guard запущен',
      liveDown: 'Guard недоступен на этом порту',
      liveHint: 'Только публичный health (mode/version); без токена и значений секретов.',
    };

    const css = `
.lg-page { display: flex; flex-direction: column; gap: 16px; padding: 16px; color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 1.5; }
.lg-card { background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; padding: 14px 16px; display: flex; flex-direction: column; gap: 8px; }
.lg-h { font-weight: 600; font-size: 14px; }
.lg-dim { color: var(--dsw-alias-label-secondary); }
.lg-cap { color: var(--dsw-alias-label-caption); font-size: 12px; }
.lg-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.lg-input { flex: 1; min-width: 200px; background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; color: var(--dsw-alias-label-primary); padding: 6px 10px; font-size: 13px; }
.lg-port { flex: 0 0 90px; min-width: 70px; }
.lg-btn { background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-primary); border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; padding: 6px 14px; font-size: 13px; cursor: pointer; }
.lg-btn:hover { background: var(--dsw-alias-interactive-bg-hover); }
.lg-btn:disabled { opacity: 0.5; cursor: default; }
.lg-btn-ghost { background: transparent; color: var(--dsw-alias-label-secondary); border: 1px solid var(--dsw-alias-border-l2); }
.lg-btn-ghost:hover { background: var(--dsw-alias-bg-layer-2); }
.lg-list { margin: 0; padding-left: 0; list-style: none; display: flex; flex-direction: column; gap: 6px; }
`;

    function GuardPage({ form, t, embedded }) {
      const snap = useSyncExternalStore(cb => form.subscribe(cb), () => form.getSnapshot());
      const current = snap.status === 'ready' ? (snap.value && snap.value.configPath) || '' : '';
      const [draft, setDraft] = useState(current);
      const [note, setNote] = useState(null);
      const [copyNote, setCopyNote] = useState(null);
      const [busy, setBusy] = useState(false);
      const [guardPort, setGuardPort] = useState('8787');
      const [live, setLive] = useState({ status: 'checking' });
      const guardUrl = 'http://127.0.0.1:' + (guardPort.trim() || '8787');
      useEffect(() => { setDraft(current); }, [current]);
      useEffect(() => {
        let cancelled = false;
        const port = guardPort.trim() || '8787';
        if (typeof fetch !== 'function') { setLive({ status: 'down' }); return () => { cancelled = true; }; }
        setLive({ status: 'checking' });
        fetch('http://127.0.0.1:' + port + '/', { cache: 'no-store' })
          .then(res => res.json())
          .then(body => { if (!cancelled) setLive(body?.guard === 'llm-guard' ? { status: 'up', mode: body.mode, version: body.version } : { status: 'down' }); })
          .catch(() => { if (!cancelled) setLive({ status: 'down' }); });
        return () => { cancelled = true; };
      }, [guardPort]);
      const copy = async url => {
        try {
          await navigator.clipboard.writeText(url);
          setCopyNote(t('copied'));
        } catch {
          setCopyNote(t('copyManual'));
        }
      };
      const write = async op => {
        setBusy(true); setNote(null);
        try {
          const ok = await op();
          setNote(ok ? t('saved') : t('refused'));
        } catch { setNote(t('refused')); }
        setBusy(false);
      };
      return h('div', { className: 'lg-page' },
        h('style', null, css),
        embedded ? null : h('div', { className: 'lg-card' },
          h('div', { className: 'lg-h' }, t('title')),
          h('div', { className: 'lg-dim' }, t('intro')),
          h('div', { className: 'lg-cap' }, t('agentNote'))),
        h('div', { className: 'lg-card' },
          h('div', { className: 'lg-h' }, t('setupTitle')),
          h('ul', { className: 'lg-list' },
            h('li', null, t('step1')), h('li', null, t('step2')), h('li', null, t('step3')), h('li', null, t('step4'))),
          h('div', { className: 'lg-row' },
            h('span', { className: 'lg-cap' }, t('copyHint')),
            h('input', { className: 'lg-input lg-port', value: guardPort, inputMode: 'numeric', 'aria-label': t('portLabel'), onChange: e => setGuardPort(e.target.value) }),
            h('button', { className: 'lg-btn lg-btn-ghost', title: guardUrl, onClick: () => copy(guardUrl) }, t('copyAnthropic')),
            h('button', { className: 'lg-btn lg-btn-ghost', title: guardUrl + '/v1', onClick: () => copy(guardUrl + '/v1') }, t('copyOpenai')),
            copyNote ? h('span', { className: 'lg-cap', role: 'status' }, copyNote) : null)),
        h('div', { className: 'lg-card' },
          h('div', { className: 'lg-h' }, t('liveTitle')),
          h('div', { className: 'lg-dim', role: 'status' },
            live.status === 'up' ? t('liveUp') + ' · mode=' + live.mode + ' · ' + live.version
              : live.status === 'checking' ? t('liveChecking') : t('liveDown')),
          h('div', { className: 'lg-cap' }, t('liveHint'))),
        h('div', { className: 'lg-card' },
          h('div', { className: 'lg-h' }, t('warnTitle')),
          h('ul', { className: 'lg-list lg-dim' },
            h('li', null, t('warn1')), h('li', null, t('warn2')), h('li', null, t('warn3')))),
        h('div', { className: 'lg-card' },
          h('div', { className: 'lg-h' }, t('cfgTitle')),
          snap.status === 'loading' ? h('div', { className: 'lg-dim' }, t('loading'))
            : snap.status === 'unavailable' ? h('div', { className: 'lg-dim' }, t('unavailable'))
            : h(React.Fragment, null,
              h('div', { className: 'lg-row' },
                h('input', { className: 'lg-input', value: draft, placeholder: 'config.json', 'aria-label': t('cfgLabel'), spellCheck: false, onChange: e => setDraft(e.target.value) }),
                h('button', { className: 'lg-btn', disabled: busy || !snap.writable, onClick: () => write(() => draft.trim() ? form.set('configPath', draft.trim()) : form.unset('configPath')) }, t('save')),
                h('button', { className: 'lg-btn lg-btn-ghost', disabled: busy || !snap.writable, onClick: () => write(() => form.unset('configPath')) }, t('clear'))),
              h('div', { className: 'lg-cap' }, t('cfgHint')),
              note ? h('div', { className: 'lg-cap', role: 'status' }, note) : null)));
    }

    return {
      inject: ['slots', 'locale', 'configForms'],
      apply(ctx) {
        // Minimal profiles may expose none of the UI services; the module must still load and leave them alone.
        if (!ctx.slots || !ctx.locale || !ctx.configForms) return;
        // A host that rejects an effect must not take the whole settings page down with it.
        const runEffect = (body, label) => {
          try {
            ctx.effect(() => {
              try { return body(); } catch { return undefined; }
            }, label);
          } catch { /* effect unsupported in this profile */ }
        };
        runEffect(() => ctx.locale.register('llmGuard', { en, ru }), 'llm-guard: dictionaries');
        let t;
        let form;
        try {
          t = ctx.locale.bind('llmGuard');
          form = ctx.configForms.get('llm-guard');
        } catch { return; }
        // Without a row config form the page cannot render its fields; leave the profile untouched.
        if (!form) return;
        runEffect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: 'llm-guard', order: 60, label: () => t('title'), locale: 'llmGuard',
        }, props => h(GuardPage, { ...props, form, t }))), 'llm-guard: settings page');
        // The Plugins row page claims settings.section only via module attribution; the keyed row-config slot
        // is the documented way to put this page on the llm-guard row (key = <package>#<row id>).
        runEffect(() => ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config', key: 'llm-guard#llm-guard',
        }, props => props.view === 'summary' ? h('span', null, t('intro')) : h(GuardPage, { form, t, embedded: true }))), 'llm-guard: row config page');
      },
    };
  },
});
