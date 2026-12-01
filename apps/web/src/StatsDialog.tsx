import { type ChangeEvent, useEffect, useRef, useState } from "react";
import type { DailyRecord } from "../../../packages/game-engine/src/model.ts";
import { useBackdropClose } from "./dialog.ts";
import type { Messages } from "./i18n.ts";
import {
  applyHistoryImport,
  type HistoryImportPlan,
  historyFileLimit,
  planHistoryImport,
  readHistoryFile,
  readStoredRecords,
  recordsKey,
  serializeHistory,
} from "./records.ts";
import { dailyAttemptLimit, stats } from "./results.ts";

type Preview = { incoming: DailyRecord[]; plan: HistoryImportPlan };
type Feedback = { role: "alert" | "status"; message: keyof Messages };
export type AccountStats =
  | { status: "loading" | "error" }
  | { status: "ready"; records: DailyRecord[] };

function StatsSummary({
  records,
  t,
  empty = t.noStats,
}: {
  records: DailyRecord[];
  t: Messages;
  empty?: string;
}) {
  const data = stats(records);
  return (
    <>
      <div className="stats-grid">
        {(["played", "wins", "winRate", "streak", "best"] as const).map((k) => (
          <div key={k}>
            <strong>{data[k]}</strong>
            <span>{t[k]}</span>
          </div>
        ))}
      </div>
      <h3>{t.distribution}</h3>
      {data.played === 0 && <p>{empty}</p>}
      <div className="distribution">
        {data.distribution.map((count, index) => (
          <div key={`attempt-${index + 1}`}>
            <span>{index + 1}</span>
            <div
              style={{ width: `${Math.max(4, (count / Math.max(1, ...data.distribution)) * 85)}%` }}
            >
              {count}
            </div>
          </div>
        ))}
      </div>
    </>
  );
}

export function StatsDialog({
  account,
  records,
  t,
  storageKey = recordsKey,
  onImport,
  onClose,
}: {
  account?: { state: AccountStats; onRetry: () => void };
  records: DailyRecord[];
  t: Messages;
  storageKey?: string;
  onImport: (records: DailyRecord[]) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const importButton = useRef<HTMLButtonElement>(null);
  const previewHeading = useRef<HTMLHeadingElement>(null);
  const feedbackText = useRef<HTMLParagraphElement>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [busy, setBusy] = useState<"reading" | "saving" | null>(null);
  const [showLocal, setShowLocal] = useState(false);
  const local = !account || showLocal;
  const accountRecords = account?.state.status === "ready" ? account.state.records : undefined;
  const backdropClose = useBackdropClose();
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  useEffect(() => {
    const target = feedback ? feedbackText.current : previewHeading.current;
    target?.focus({ preventScroll: true });
    target?.scrollIntoView?.({ block: "start" });
  }, [preview, feedback]);

  function downloadHistory() {
    const blob = new Blob([serializeHistory(records)], { type: "application/json" });
    if (blob.size > historyFileLimit) {
      setFeedback({ role: "alert", message: "historyFileTooLarge" });
      return;
    }
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "cineclue-daily-history.json";
    link.hidden = true;
    ref.current?.append(link);
    link.click();
    link.remove();
    const revoke = URL.revokeObjectURL.bind(URL);
    window.setTimeout(() => revoke(url), 1000);
  }

  async function previewFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file || busy) return;
    setPreview(null);
    setFeedback(null);
    setBusy("reading");
    const result = await readHistoryFile(file);
    setBusy(null);
    if ("error" in result) {
      setFeedback({ role: "alert", message: result.error });
      return;
    }
    const current = readStoredRecords(storageKey);
    if (!current) {
      setFeedback({ role: "alert", message: "localUnavailable" });
      return;
    }
    setPreview({ incoming: result.records, plan: planHistoryImport(result.records, current) });
  }

  async function confirmImport() {
    if (!preview || busy) return;
    setFeedback(null);
    setBusy("saving");
    const result = await applyHistoryImport(preview.incoming, preview.plan, storageKey);
    setBusy(null);
    if (result.status === "unavailable") {
      setFeedback({ role: "alert", message: "localUnavailable" });
    } else if (result.status === "changed") {
      setPreview({ incoming: preview.incoming, plan: result.plan });
      setFeedback({ role: "status", message: "historyChanged" });
    } else {
      onImport(result.records);
      setPreview(null);
      setFeedback({ role: "status", message: "historyImported" });
    }
  }

  function cancelImport() {
    setPreview(null);
    setFeedback(null);
    importButton.current?.focus();
  }

  const describe = (record: DailyRecord) =>
    `${record.won ? t.historyWin : t.historyLoss} (${record.attempts}/${dailyAttemptLimit})`;
  return (
    <dialog
      ref={ref}
      className="stats-dialog"
      aria-labelledby="stats-title"
      onClose={onClose}
      onCancel={(event) => {
        if (busy === "saving") event.preventDefault();
      }}
      {...(busy === "saving" ? {} : backdropClose)}
    >
      <div className="dialog-heading">
        <h2 id="stats-title">{t.stats}</h2>
        <button
          type="button"
          disabled={busy === "saving"}
          onClick={() => ref.current?.close()}
          aria-label={t.closeDialog}
        >
          ×
        </button>
      </div>
      {account && (
        <div className="button-row stats-scope">
          <button
            type="button"
            className={local ? undefined : "primary"}
            aria-pressed={!local}
            disabled={busy !== null}
            onClick={() => setShowLocal(false)}
          >
            {t.accountStats}
          </button>
          <button
            type="button"
            className={local ? "primary" : undefined}
            aria-pressed={local}
            disabled={busy !== null}
            onClick={() => setShowLocal(true)}
          >
            {t.localHistory}
          </button>
        </div>
      )}
      {local ? (
        <>
          <StatsSummary records={records} t={t} empty={account ? t.localHistoryEmpty : undefined} />
          <small>{t.statsNote}</small>
        </>
      ) : accountRecords ? (
        <>
          <StatsSummary records={accountRecords} t={t} />
          {accountRecords.length > 0 && (
            <details className="stats-history">
              <summary>{t.dailyHistory}</summary>
              <ul>
                {accountRecords.map((record) => (
                  <li key={record.date}>
                    <time dateTime={record.date}>{record.date}</time>
                    <span>{describe(record)}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      ) : account?.state.status === "error" ? (
        <>
          <p role="alert">{t.accountStatsError}</p>
          <button type="button" onClick={account.onRetry}>
            {t.retry}
          </button>
        </>
      ) : (
        <p role="status">{t.accountStatsLoading}</p>
      )}
      <div className="history-transfer" hidden={!local}>
        <div className="button-row">
          <button type="button" disabled={busy !== null} onClick={downloadHistory}>
            {t.exportHistory}
          </button>
          <button
            type="button"
            ref={importButton}
            disabled={busy !== null}
            onClick={() => fileInput.current?.click()}
          >
            {t.importHistory}
          </button>
          <input
            ref={fileInput}
            type="file"
            accept=".json,application/json"
            aria-label={t.importHistory}
            onChange={(event) => void previewFile(event)}
            hidden
          />
        </div>
        {busy && <p role="status">{busy === "reading" ? t.historyReading : t.historySaving}</p>}
        {feedback && (
          <p ref={feedbackText} role={feedback.role} tabIndex={-1}>
            {t[feedback.message]}
          </p>
        )}
        {preview && (
          <section className="history-preview" aria-labelledby="history-preview-title">
            <h3 id="history-preview-title" ref={previewHeading} tabIndex={-1}>
              {t.historyPreview}
            </h3>
            <dl className="history-counts">
              <div>
                <dt>{t.historyToAdd}</dt>
                <dd>{preview.plan.additions.length}</dd>
              </div>
              <div>
                <dt>{t.historyMatching}</dt>
                <dd>{preview.plan.matching}</dd>
              </div>
              <div>
                <dt>{t.historyConflicting}</dt>
                <dd>{preview.plan.conflicts.length}</dd>
              </div>
            </dl>
            {preview.plan.conflicts.length > 0 && (
              <>
                <p>{t.historyKeepLocal}</p>
                <ul className="history-conflicts">
                  {preview.plan.conflicts.map(({ local, incoming }) => (
                    <li key={local.date}>
                      <time dateTime={local.date}>{local.date}</time>
                      <span>
                        {t.historyLocalResult} <strong>{describe(local)}</strong>
                      </span>
                      <span>
                        {t.historyFileResult} <strong>{describe(incoming)}</strong>
                      </span>
                    </li>
                  ))}
                </ul>
              </>
            )}
            <div className="button-row">
              <button
                type="button"
                className="primary"
                disabled={busy !== null}
                onClick={() => void confirmImport()}
              >
                {t.confirmImport}
              </button>
              <button type="button" disabled={busy !== null} onClick={cancelImport}>
                {t.cancelImport}
              </button>
            </div>
          </section>
        )}
      </div>
    </dialog>
  );
}
