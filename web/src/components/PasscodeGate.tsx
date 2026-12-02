import React, { useEffect, useId, useRef, useState } from 'react';
import { Eye, EyeOff, Moon, RefreshCw, ShieldCheck, Sun } from 'lucide-react';
import {
  api,
  saveStoredPasscodeSession,
  saveStoredToken,
  type PasscodeStatusDTO,
} from '../api';

interface PasscodeGateProps {
  mode: 'passcode' | 'api_token' | 'error';
  theme: 'dark' | 'light';
  onToggleTheme: () => void;
  rememberDays: number;
  token: string;
  gateError?: string | null;
  onRetryCheck?: () => void;
  onUnlocked: (status: PasscodeStatusDTO, nextApiToken?: string) => void;
}

export const PasscodeGate: React.FC<PasscodeGateProps> = ({
  mode,
  theme,
  onToggleTheme,
  rememberDays,
  token,
  gateError,
  onRetryCheck,
  onUnlocked,
}) => {
  const inputId = useId();
  const hintId = useId();
  const errorId = useId();
  const headingId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);

  const [credential, setCredential] = useState('');
  const [showCredential, setShowCredential] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, [mode]);

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const trimmed = credential.trim();
    if (!trimmed) {
      setErrorText(mode === 'api_token' ? '请输入服务端访问令牌后再继续。' : '请输入访问口令后再继续。');
      inputRef.current?.focus();
      return;
    }

    setSubmitting(true);
    setErrorText(null);
    try {
      if (mode === 'api_token') {
        const st = await api.getPasscodeStatus(trimmed);
        if (!st.authenticated) {
          throw new Error('访问令牌无效，请核对后重新输入');
        }
        saveStoredToken(trimmed);
        setCredential('');
        onUnlocked(st, trimmed);
        return;
      }

      const res = await api.verifyPasscode(trimmed, token);
      if (res.session_token && res.expires_at) {
        saveStoredPasscodeSession({
          token: res.session_token,
          expiresAt: res.expires_at,
          rememberDays: res.remember_days,
        });
      }
      setCredential('');
      onUnlocked({
        enabled: res.enabled,
        authenticated: true,
        remember_days: res.remember_days,
        expires_at: res.expires_at,
        updated_at: null,
        ...(res.config_store_backend !== undefined
          ? { config_store_backend: res.config_store_backend }
          : {}),
        ...(res.database_configured !== undefined
          ? { database_configured: res.database_configured }
          : {}),
      });
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : '验证失败，请核对后重试。');
      inputRef.current?.focus();
      inputRef.current?.select();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="passcode-gate-stage schale-gate-layout">
      <div className="schale-gate-bg" aria-hidden="true" />
      <div className="schale-gate-fade" aria-hidden="true" />

      <div className="schale-gate-topbar">
        <div className="gate-brand">
          <img src="/assets/schale-avatar.jpg?v=7" alt="" className="checking-avatar-mini" />
          <strong>ASTRA</strong>
          <span>OS</span>
        </div>

        <button
          type="button"
          className="schale-icon-btn"
          onClick={onToggleTheme}
          title={theme === 'dark' ? '切换到晴空沙勒浅色主题' : '切换到星夜沙勒深色主题'}
          aria-label="切换主题"
        >
          {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
        </button>
      </div>

      <div className="schale-gate-shell">
        <section className="passcode-gate-card" role="dialog" aria-modal="true" aria-labelledby={headingId}>
          <div className="gate-top-accent" aria-hidden="true" />

          <div className="passcode-gate-hero">
            <div className="passcode-avatar-ring">
              <img src="/assets/schale-avatar.jpg?v=7" alt="Astra" className="chibi-img" />
            </div>
            <div className="passcode-badge-row">
              <span className="skew-tag azure">
                {mode === 'api_token' ? 'API TOKEN' : 'SCHALE ACCESS'}
              </span>
              {mode === 'passcode' && (
                <span className="chip sky">本机 {rememberDays} 天免验证</span>
              )}
            </div>
            <h1 id={headingId} className="passcode-gate-title">
              {mode === 'error'
                ? '无法校验访问状态'
                : mode === 'api_token'
                  ? '请输入服务端访问令牌'
                  : 'GRAPHITI ASTRA 控制台已锁定'}
            </h1>
            <p className="passcode-gate-sub">
              {mode === 'error'
                ? '安全策略已拦截访问，请检查网络连接后重试校验。'
                : mode === 'api_token'
                  ? '当前控制台启用了 API_AUTH_TOKEN 保护。请输入访问令牌解锁（凭证仅保留在本机浏览器）。'
                  : `未验证禁止访问控制台。验证通过后免验证凭证仅保留在当前浏览器本地（${rememberDays} 天），清理缓存或更换电脑均需重新验证。`}
            </p>
          </div>

          {mode === 'error' ? (
            <div className="passcode-gate-form">
              {gateError && (
                <div className="feedback-box error" role="alert">
                  ✘ {gateError}
                </div>
              )}
              <button
                type="button"
                className="btn-primary passcode-submit-btn"
                onClick={onRetryCheck}
              >
                <RefreshCw size={15} /> 重新校验访问状态
              </button>
            </div>
          ) : (
            <form
              className="passcode-gate-form"
              method="post"
              aria-labelledby={headingId}
              onSubmit={handleSubmit}
              noValidate
            >
              <div className="field">
                <label className="field-label" htmlFor={inputId}>
                  {mode === 'api_token' ? '访问令牌 (API_AUTH_TOKEN)' : '访问口令'}{' '}
                  <span aria-hidden="true">*</span>
                </label>
                <span id={hintId} className="passcode-hint">
                  {mode === 'api_token'
                    ? '输入后仅保存在本机浏览器 localStorage'
                    : '支持直接粘贴；不影响 /mcp 客户端接入'}
                </span>
                <div className="passcode-input-wrap">
                  <input
                    ref={inputRef}
                    id={inputId}
                    name={mode === 'api_token' ? 'api_token' : 'passcode'}
                    type={showCredential ? 'text' : 'password'}
                    className="input passcode-input"
                    value={credential}
                    onChange={(e) => {
                      setCredential(e.target.value);
                      if (errorText) setErrorText(null);
                    }}
                    placeholder={mode === 'api_token' ? '输入服务端 API_AUTH_TOKEN...' : '输入访问口令...'}
                    autoComplete="current-password"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    enterKeyHint="done"
                    required
                    aria-invalid={errorText ? 'true' : 'false'}
                    aria-describedby={errorText ? `${hintId} ${errorId}` : hintId}
                  />
                  <button
                    type="button"
                    className="passcode-eye-btn"
                    aria-pressed={showCredential}
                    aria-label={showCredential ? '隐藏输入内容' : '显示输入内容'}
                    onClick={() => setShowCredential((v) => !v)}
                  >
                    {showCredential ? <EyeOff size={15} /> : <Eye size={15} />}
                  </button>
                </div>
                {errorText && (
                  <div id={errorId} className="feedback-box error" role="alert">
                    ✘ {errorText}
                  </div>
                )}
              </div>

              <button type="submit" className="btn-primary passcode-submit-btn" disabled={submitting}>
                <ShieldCheck size={16} />
                {submitting
                  ? '验证中...'
                  : mode === 'api_token'
                    ? '验证令牌并进入工作台'
                    : `验证并进入工作台（本机 ${rememberDays} 天免验证）`}
              </button>
            </form>
          )}
        </section>
      </div>
    </div>
  );
};
