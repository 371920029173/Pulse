import { useEffect, useState } from 'react';
import { fetchJSON, putSettings } from '../lib/api';
import { t } from '../lib/i18n';
import styles from './SetupGate.module.css';

/**
 * 首次启动引导（2026-11-28）。
 *
 * 为什么要有它：装完之后没有 key 时，用户看到的是一屏报错（每轮请求都失败），而不是
 * 一个"在这儿填"的框。用户对上一版的原话是「捣鼓半天也没成功」——失败不是因为难，
 * 是因为没有任何一处告诉他缺什么、填在哪。
 *
 * 三条设计约束（都是踩过的）：
 *   · **不猜 API 形状**：只有 /api/settings（GET）与保存（PUT）两个已存在的调用，
 *     保存后重新 GET 一次，用 llm.hasKey 确认真的生效，而不是"点了按钮就当成功"。
 *   · **不拦人**：key 已经配好时它一行都不渲染；用户想跳过也能跳过（点「稍后再说」），
 *     只是那句提示会留在状态栏之外、不影响使用。
 *   · **文案全走 t()**：i18n 是棘轮（硬编码中文基线 0），这里一个裸字符串都不能有。
 */
export function SetupGate() {
  const [checking, setChecking] = useState(true);
  const [needSetup, setNeedSetup] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [baseUrl, setBaseUrl] = useState('https://api.deepseek.com');
  const [model, setModel] = useState('deepseek-flash');
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  useEffect(() => {
    let alive = true;
    fetchJSON<{ llm?: { hasKey?: boolean; model?: string; baseUrl?: string } }>('/api/settings')
      .then((d) => {
        if (!alive) return;
        if (d.llm?.baseUrl) setBaseUrl(d.llm.baseUrl);
        if (d.llm?.model) setModel(d.llm.model);
        setNeedSetup(!d.llm?.hasKey);
      })
      .catch(() => {
        /* 服务端还没起来：不弹引导，界面自己会显示连接失败的原因 */
        if (alive) setNeedSetup(false);
      })
      .finally(() => { if (alive) setChecking(false); });
    return () => { alive = false; };
  }, []);

  if (checking || !needSetup || dismissed) return null;

  async function saveAndVerify() {
    if (!apiKey.trim()) {
      setMsg(t('请先填入 API key'));
      return;
    }
    setBusy(true);
    setMsg('');
    try {
      await putSettings({ provider: 'openai', baseUrl: baseUrl.trim(), model: model.trim(), apiKey: apiKey.trim() });
      /*
       * 真的回读一次再宣布成功：保存接口返回 ok 不等于 key 生效（可能被写进别的字段、
       * 或被环境变量盖住）—— 这里以 llm.hasKey 为准，而不是以"按钮点过了"为准。
       */
      const after = await fetchJSON<{ llm?: { hasKey?: boolean } }>('/api/settings');
      if (after.llm?.hasKey) {
        setMsg(t('已保存，可以开始使用了'));
        setDismissed(true);
      } else {
        setMsg(t('保存了，但服务端仍认为没有 key —— 检查 .env 里是否已有 OPENAI_API_KEY 覆盖了这里的设置'));
      }
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={styles.gate} role="dialog" aria-modal="true">
      <div className={styles.card}>
        <h2 className={styles.title}>{t('还差一步：配置模型')}</h2>
        <p className={styles.hint}>
          {t('Pulse 需要一个模型服务才能对话。填好下面三项就能用，之后可以在设置里随时修改。')}
        </p>
        <label className={styles.field}>
          {t('服务地址')}
          <input className={styles.input} value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://api.deepseek.com" />
        </label>
        <label className={styles.field}>
          {t('模型名')}
          <input className={styles.input} value={model} onChange={(e) => setModel(e.target.value)} placeholder="deepseek-flash" />
        </label>
        <label className={styles.field}>
          {t('API key')}
          <input
            className={styles.input}
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder={t('粘贴你的 key')}
            autoFocus
          />
        </label>
        {msg ? <p className={styles.msg}>{msg}</p> : null}
        <div className={styles.actions}>
          <button type="button" className={styles.primary} disabled={busy} onClick={() => void saveAndVerify()}>
            {busy ? t('保存中…') : t('保存并开始使用')}
          </button>
          <button type="button" className={styles.button} onClick={() => setDismissed(true)}>{t('稍后再说')}</button>
        </div>
        <p className={styles.foot}>
          {t('key 只写进本机工作区的配置，不会上传到任何地方。')}
        </p>
      </div>
    </div>
  );
}
