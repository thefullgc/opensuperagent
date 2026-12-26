import { useConfirm } from "@/components/ui/form-context";
import { useEffect, useState } from "react";
import { api, type Overview, type DeliveryIssue } from "../api";
import { t as tr, useLocale } from "../i18n";
import { Button } from "../components/ui/button";
import { EmptyState, PageHeading, SourceIcon } from "../components/shared";
import { sourceName, time } from "../lib/presentation";

export function DeliveryIssues({
  data,
  notify,
  refresh,
}: {
  data: Overview;
  notify: (text: string, error?: boolean) => void;
  refresh: () => Promise<void>;
}) {
  const ask = useConfirm();
  useLocale();
  const [offset, setOffset] = useState(0);
  const [items, setItems] = useState<DeliveryIssue[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let disposed = false;
    void api
      .deliveryIssues(offset)
      .then(({ deliveries }) => {
        if (disposed) return;
        if (!deliveries.length && offset) setOffset(Math.max(0, offset - 50));
        setItems(deliveries);
        setError("");
      })
      .catch((e) => {
        if (!disposed) setError(String(e));
      });
    return () => {
      disposed = true;
    };
  }, [data.generatedAt, offset]);
  async function act(item: DeliveryIssue, action: "retry" | "sent" | "failed") {
    const prompt =
      action === "retry"
        ? tr("ops.retryPrompt", { v0: item.target })
        : tr("ops.confirm", {
            v0: tr(action === "sent" ? "ops.confirmSent" : "ops.confirmFailed"),
          });
    if (
      busy ||
      !(await ask({
        message: prompt,
        action: tr(
          action === "retry"
            ? "ops.retry"
            : action === "sent"
              ? "ops.confirmSent"
              : "ops.confirmFailed",
        ),
      }))
    )
      return;
    setBusy(true);
    try {
      if (action === "retry") await api.retryDelivery(item.id, item.updatedAt);
      else await api.resolveDelivery(item.id, action);
      notify(
        tr(
          action === "retry" ? "ops.retryQueued" : "details.deliveryConfirmed",
        ),
      );
    } catch (e) {
      notify(String(e), true);
    } finally {
      await refresh();
      setBusy(false);
    }
  }
  return (
    <>
      <PageHeading
        eyebrow="DELIVERY"
        title={tr("nav.issues")}
        description={tr("ops.issueHint")}
      />
      <section className="panel ops-issues">
        {error ? (
          <div className="error-banner">{error}</div>
        ) : !items ? (
          tr("shell.loading")
        ) : !items.length ? (
          <EmptyState title={tr("ops.healthy")} />
        ) : (
          items.map((item) => (
            <article key={item.id}>
              <div>
                <SourceIcon source={item.channel} />
                <strong>{sourceName(item.channel)}</strong>
                <span className="tag orange">
                  {tr(
                    item.status === "unknown"
                      ? "details.deliveryUnknown"
                      : "details.deliveryFailed",
                  )}
                </span>
                <time>{time(item.updatedAt, true)}</time>
              </div>
              <code>
                {item.target} · {item.id}
              </code>
              <p>{item.lastError}</p>
              <details>
                <summary>{tr("ops.records")}</summary>
                <pre>{item.content}</pre>
              </details>
              <div>
                {item.status === "failed" ? (
                  <Button
                    variant="outline"
                    disabled={busy}
                    onClick={() => act(item, "retry")}
                  >
                    {tr("ops.retry")}
                  </Button>
                ) : (
                  <>
                    <Button
                      variant="outline"
                      disabled={busy}
                      onClick={() => act(item, "sent")}
                    >
                      {tr("ops.confirmSent")}
                    </Button>
                    <Button
                      variant="outline"
                      disabled={busy}
                      onClick={() => act(item, "failed")}
                    >
                      {tr("ops.confirmFailed")}
                    </Button>
                  </>
                )}
              </div>
            </article>
          ))
        )}
        {(offset > 0 || data.stats.deliveryIssues > 50) && (
          <div className="list-footer">
            <Button
              variant="outline"
              disabled={!offset}
              onClick={() => setOffset(offset - 50)}
            >
              {tr("connections.prevPage")}
            </Button>
            <Button
              variant="outline"
              disabled={offset + 50 >= data.stats.deliveryIssues}
              onClick={() => setOffset(offset + 50)}
            >
              {tr("connections.nextPage")}
            </Button>
          </div>
        )}
      </section>
    </>
  );
}
