import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "./api.ts";
import { clientLog } from "./clientLog.ts";
import { type Strings, strings } from "./i18n.ts";

type Phase = "starting" | "no-token" | "ready" | "ended";
type Tab = "overview" | "lowStock" | "orders" | "security";

// The launch token is single-use: make sure it is redeemed exactly once per page load.
let startPromise: Promise<api.StartResult | null> | null = null;
const startOnce = (token: string | null) => (startPromise ??= token ? api.startSession(token) : api.resumeSession());

const RENEW_EVERY_MS = 10 * 60_000;

export function App({ launchToken, language }: { launchToken: string | null; language: string }) {
  const t = strings(language);
  const [phase, setPhase] = useState<Phase>("starting");
  const [start, setStart] = useState<api.StartResult | null>(null);
  const [expiresAt, setExpiresAt] = useState(0);
  const [tab, setTab] = useState<Tab>("overview");
  const lastActivity = useRef(Date.now());

  const onAuthError = useCallback((e: unknown) => {
    if (e instanceof api.ApiError && e.status === 401) {
      clientLog("warn", "session.ended", "server refused the session", { reason: e.code });
      api.dropSession();
      setPhase("ended");
      return true;
    }
    return false;
  }, []);

  useEffect(() => {
    startOnce(launchToken)
      .then((r) => {
        if (!r) {
          clientLog("warn", "launch.no_token", "opened without a token and no session to resume");
          setPhase("no-token");
          return;
        }
        clientLog("info", launchToken ? "launch.session_started" : "launch.session_resumed", undefined, {
          outcome: r.launch.outcome,
          rotated: r.launch.rotated,
        });
        setStart(r);
        setExpiresAt(r.expiresAt);
        setPhase("ready");
      })
      .catch((e) => {
        clientLog("warn", "launch.refused", e instanceof Error ? e.message : String(e), { status: e?.status });
        setPhase("no-token");
      });
  }, [launchToken]);

  // Renew the session only while the merchant is active; an idle session simply ends.
  useEffect(() => {
    if (phase !== "ready") return;
    const mark = () => (lastActivity.current = Date.now());
    const events = ["pointerdown", "keydown", "scroll"] as const;
    events.forEach((e) => window.addEventListener(e, mark, { passive: true }));
    const timer = window.setInterval(async () => {
      if (Date.now() - lastActivity.current > RENEW_EVERY_MS) return;
      try {
        const r = await api.renewSession();
        setExpiresAt(r.expiresAt);
        clientLog("debug", "session.renewed");
      } catch (e) {
        onAuthError(e);
      }
    }, RENEW_EVERY_MS);
    const expiry = window.setInterval(() => {
      setExpiresAt((at) => {
        if (at && Date.now() > at) {
          clientLog("info", "session.ended", "idle timeout", { reason: "idle" });
          api.dropSession();
          setPhase("ended");
        }
        return at;
      });
    }, 15_000);
    return () => {
      events.forEach((e) => window.removeEventListener(e, mark));
      window.clearInterval(timer);
      window.clearInterval(expiry);
    };
  }, [phase, onAuthError]);

  if (phase === "starting") return <Centered title={t.starting} spinner />;
  if (phase === "no-token") return <Centered title={t.noTokenTitle} body={t.noTokenBody} icon="🔒" />;
  if (phase === "ended" || !start) return <Centered title={t.endedTitle} body={t.endedBody} icon="⏱" />;

  const tabs: Tab[] = ["overview", "lowStock", "orders", "security"];
  return (
    <div className="shell">
      <header className="top">
        <div>
          <div className="brand">
            <span className="logo">◆</span> {t.appName}
          </div>
          <div className="muted">{t.tagline}</div>
        </div>
        <div className="store">
          <strong>{start.store.name || `#${start.store.id}`}</strong>
          {start.store.url && (
            <a href={start.store.url} target="_blank" rel="noopener noreferrer">
              {t.storeLink} ↗
            </a>
          )}
        </div>
      </header>
      <nav className="tabs">
        {tabs.map((k) => (
          <button
            key={k}
            className={tab === k ? "active" : ""}
            onClick={() => {
              clientLog("debug", "ui.tab", undefined, { tab: k });
              setTab(k);
            }}
          >
            {t[k]}
          </button>
        ))}
      </nav>
      <main>
        {tab === "overview" && <Overview t={t} onAuthError={onAuthError} go={setTab} />}
        {tab === "lowStock" && <LowStock t={t} onAuthError={onAuthError} />}
        {tab === "orders" && <Orders t={t} onAuthError={onAuthError} />}
        {tab === "security" && (
          <Security
            t={t}
            start={start}
            expiresAt={expiresAt}
            onAuthError={onAuthError}
            onEnded={() => setPhase("ended")}
          />
        )}
      </main>
    </div>
  );
}

type Props = { t: Strings; onAuthError: (e: unknown) => boolean };

function useLoad<T>(load: () => Promise<T>, onAuthError: (e: unknown) => boolean) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<api.ApiError | null>(null);
  const run = useCallback(() => {
    setError(null);
    load()
      .then(setData)
      .catch((e) => {
        if (!onAuthError(e)) setError(e instanceof api.ApiError ? e : new api.ApiError(0, "error", String(e)));
      });
  }, [load, onAuthError]);
  useEffect(run, [run]);
  return { data, error, reload: run };
}

function Overview({ t, onAuthError, go }: Props & { go: (t: Tab) => void }) {
  const low = useLoad(api.getLowStock, onAuthError);
  const orders = useLoad(api.getOrders, onAuthError);
  return (
    <div className="grid">
      <button className="kpi" onClick={() => go("lowStock")}>
        <span className="kpi-value">{low.data ? low.data.products.length : low.error ? "—" : "…"}</span>
        <span className="muted">
          {t.lowStockCount} ({low.data?.threshold ?? "…"})
        </span>
      </button>
      <button className="kpi" onClick={() => go("orders")}>
        <span className="kpi-value">{orders.data ? orders.data.total : orders.error ? "—" : "…"}</span>
        <span className="muted">{t.recentOrders}</span>
      </button>
      {(low.error || orders.error) && <ErrorBox t={t} error={(low.error ?? orders.error)!} retry={() => (low.reload(), orders.reload())} />}
    </div>
  );
}

function LowStock({ t, onAuthError }: Props) {
  const { data, error, reload } = useLoad(api.getLowStock, onAuthError);
  const [value, setValue] = useState<string>("");
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    if (data) setValue(String(data.threshold));
  }, [data]);

  async function save() {
    try {
      await api.saveThreshold(Number(value));
      clientLog("info", "settings.saved", undefined, { low_stock_threshold: Number(value) });
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
      reload();
    } catch (e) {
      onAuthError(e);
    }
  }

  return (
    <section className="card">
      <div className="row">
        <label>
          {t.threshold}
          <input type="number" min={0} max={10000} value={value} onChange={(e) => setValue(e.target.value)} />
        </label>
        <button className="primary" onClick={save}>
          {saved ? `✓ ${t.saved}` : t.save}
        </button>
      </div>
      {error && <ErrorBox t={t} error={error} retry={reload} />}
      {!data && !error && <p className="muted">…</p>}
      {data && data.products.length === 0 && <p className="muted">{t.noLowStock}</p>}
      {data && data.products.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>{t.product}</th>
              <th>{t.sku}</th>
              <th>{t.quantity}</th>
            </tr>
          </thead>
          <tbody>
            {data.products.map((p) => (
              <tr key={p.id}>
                <td className="product">
                  {p.image ? <img src={p.image} alt="" /> : <span className="ph" />} {p.name}
                </td>
                <td className="mono">{p.sku || "—"}</td>
                <td>
                  <span className={p.quantity <= 0 ? "pill red" : "pill amber"}>{p.quantity}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function Orders({ t, onAuthError }: Props) {
  const { data, error, reload } = useLoad(api.getOrders, onAuthError);
  return (
    <section className="card">
      {error && <ErrorBox t={t} error={error} retry={reload} />}
      {!data && !error && <p className="muted">…</p>}
      {data && data.orders.length === 0 && <p className="muted">{t.noOrders}</p>}
      {data && data.orders.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>{t.order}</th>
              <th>{t.customer}</th>
              <th>{t.status}</th>
              <th>{t.total}</th>
              <th>{t.date}</th>
            </tr>
          </thead>
          <tbody>
            {data.orders.map((o) => (
              <tr key={o.id}>
                <td className="mono">#{o.code}</td>
                <td>{o.customer}</td>
                <td>
                  <span className="pill">{o.status}</span>
                </td>
                <td>{o.total}</td>
                <td className="muted">{o.createdAt.slice(0, 16)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function Security({
  t,
  start,
  expiresAt,
  onAuthError,
  onEnded,
}: Props & { start: api.StartResult; expiresAt: number; onEnded: () => void }) {
  const { data } = useLoad(api.getMe, onAuthError);
  const [confirm, setConfirm] = useState("");
  const [message, setMessage] = useState("");
  const minutesLeft = Math.max(0, Math.round((expiresAt - Date.now()) / 60_000));
  const launchText =
    start.launch.outcome === "grace" ? t.launchGrace : start.launch.rotated ? t.launchOk : t.launchNotRotated;

  async function revoke() {
    try {
      await api.revokeAll(confirm);
      clientLog("warn", "security.revoke_all", "merchant ended every session");
      api.dropSession();
      onEnded();
    } catch (e) {
      if (!onAuthError(e)) setMessage(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <div className="stack">
      <section className="card">
        <h3>{t.sessionTitle}</h3>
        <ul className="facts">
          <li>
            <span>{t.expiresIn}</span>
            <strong>
              {minutesLeft} {t.minutes}
            </strong>
          </li>
          <li>
            <span>{t.launch}</span>
            <strong className={start.launch.rotated || start.launch.outcome === "grace" ? "ok" : "warn"}>{launchText}</strong>
          </li>
          {data && (
            <>
              <li>
                <span>{t.tokenRegistered}</span>
                <strong>{data.security.tokenRegisteredAt ? new Date(data.security.tokenRegisteredAt).toLocaleString() : "—"}</strong>
              </li>
              <li>
                <span>{t.activeSessions}</span>
                <strong>{data.security.activeSessions}</strong>
              </li>
            </>
          )}
        </ul>
        <button
          onClick={async () => {
            clientLog("info", "session.ended", "merchant ended this session", { reason: "user" });
            await api.endSession();
            onEnded();
          }}
        >
          {t.signOut}
        </button>
      </section>
      {data && data.security.recentLaunches.length > 0 && (
        <section className="card">
          <h3>{t.recentLaunches}</h3>
          <table>
            <tbody>
              {data.security.recentLaunches.map((l, i) => (
                <tr key={i}>
                  <td className="muted">{new Date(l.at).toLocaleString()}</td>
                  <td>
                    <span className={l.outcome === "ok" ? "pill green" : "pill"}>{l.outcome}</span>
                  </td>
                  <td className="mono">{l.ip}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
      <section className="card danger">
        <h3>{t.dangerTitle}</h3>
        <p className="muted">{t.dangerBody}</p>
        <div className="row">
          <label>
            {t.confirmLabel}
            <input value={confirm} onChange={(e) => setConfirm(e.target.value)} placeholder={start.store.name} />
          </label>
          <button className="danger-btn" disabled={!confirm} onClick={revoke}>
            {t.dangerButton}
          </button>
        </div>
        {message && <p className="error">{message}</p>}
      </section>
    </div>
  );
}

function ErrorBox({ t, error, retry }: { t: Strings; error: api.ApiError; retry: () => void }) {
  return (
    <div className="error-box">
      <strong>{error.code === "zid_error" ? t.zidError : error.message}</strong>
      {error.code === "zid_error" && (
        <p>
          {error.message}. {t.scopeHint}
        </p>
      )}
      <button onClick={retry}>{t.retry}</button>
    </div>
  );
}

function Centered({ title, body, icon, spinner }: { title: string; body?: string; icon?: string; spinner?: boolean }) {
  return (
    <div className="centered">
      {spinner ? <div className="spinner" /> : <div className="icon">{icon}</div>}
      <h2>{title}</h2>
      {body && <p className="muted">{body}</p>}
    </div>
  );
}
