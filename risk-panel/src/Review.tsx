import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { type Api, explain, MONEY_RULES, type ReviewDetail, type RiskReason } from './api';
import { DecisionForm } from './DecisionForm';
import { useLocale } from './language';
import { Score } from './Score';

interface Props {
  id: string;
  api: Api;
  onDecided: (id: string, status: string) => Promise<void>;
  onBack: () => void;
}

export function Review({ id, api, onDecided, onBack }: Props) {
  const { t } = useLocale();
  const query = useQuery({
    queryKey: ['review', id],
    queryFn: ({ signal }) => api.review(id, signal),
  });
  const review = query.data;

  return (
    <section
      aria-label={t.review.inReview}
      className="flex min-h-0 flex-col rounded-xl border border-line bg-surface"
    >
      <button onClick={onBack} className="border-b border-line p-3 text-left text-accent lg:hidden">
        {t.review.back}
      </button>
      {review ? (
        <>
          <Details review={review} />
          {review.status === 'FLAGGED' ? (
            <DecisionForm
              review={review}
              api={api}
              onDecided={onDecided}
              onConflict={() => void query.refetch()}
            />
          ) : (
            <Outcome review={review} />
          )}
        </>
      ) : (
        <p className="p-6 text-center text-ink-soft">
          {query.isError ? explain(query.error, t) : t.loading}
        </p>
      )}
    </section>
  );
}

function Details({ review }: { review: ReviewDetail }) {
  const { t, f } = useLocale();
  const { money, dateTime } = f;
  const labels = t.review;
  const { currency } = review;
  const isPix = review.type === 'PIX';
  return (
    <div className="min-h-0 flex-1 space-y-6 overflow-y-auto p-5">
      <div className="flex items-start justify-between gap-6">
        <div className="min-w-0">
          <p className="text-3xl font-semibold">{money(review.amountCents, currency)}</p>
          <p className="mt-1 text-ink-soft">
            {labels.made(labels.types[review.type], dateTime(review.createdAt))}
          </p>
          <p className="truncate font-mono text-xs text-ink-soft">{review.id}</p>
        </div>
        <div className="w-36 shrink-0">
          <p className="text-ink-soft">{labels.risk}</p>
          <Score score={review.riskScore} wide />
        </div>
      </div>

      <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3">
        <Field label={isPix ? labels.from : labels.customer}>
          {review.account}
          <AccountStatus status={review.accountStatus} />
          <span className="block text-ink-soft">{labels.since(f.date(review.accountSince))}</span>
        </Field>
        <Field label={isPix ? labels.to : labels.merchant}>
          {review.counterparty}
          <AccountStatus status={review.counterpartyStatus} />
        </Field>
        {!isPix && (
          <Field label={labels.card}>
            {review.cardLast4 ? (
              <>
                <span className="capitalize">{review.cardBrand}</span>{' '}
                {labels.cardEnding(review.cardLast4)}
              </>
            ) : (
              labels.notProvided
            )}
          </Field>
        )}
      </dl>

      <div>
        <h2 className="font-semibold">{labels.why}</h2>
        <ul className="mt-3 space-y-4">
          {review.riskReasons.map((reason) => (
            <Reason key={reason.rule} reason={reason} currency={currency} />
          ))}
        </ul>
      </div>

      <div>
        <h2 className="font-semibold">{labels.history}</h2>
        <div className="mt-2 overflow-x-auto">
          <table className="w-full">
            <thead className="text-left text-ink-soft">
              <tr>
                <th className="py-1 font-normal">{labels.columns.date}</th>
                <th className="py-1 font-normal max-sm:hidden">{labels.columns.to}</th>
                <th className="py-1 font-normal">{labels.columns.status}</th>
                <th className="py-1 text-right font-normal">{labels.columns.amount}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line border-t border-line">
              {review.accountHistory.map((purchase) => (
                <tr key={purchase.id} className={purchase.id === review.id ? 'font-semibold' : ''}>
                  <td className="py-1.5 pr-3 whitespace-nowrap tabular-nums">
                    {dateTime(purchase.createdAt)}
                  </td>
                  <td className="max-w-32 truncate py-1.5 pr-3 max-sm:hidden">
                    {purchase.counterparty}
                  </td>
                  <td className="py-1.5 pr-3">
                    {purchase.id === review.id ? labels.thisOne : labels.statuses[purchase.status]}
                  </td>
                  <td className="py-1.5 text-right whitespace-nowrap tabular-nums">
                    {money(purchase.amountCents, purchase.currency)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-ink-soft">{label}</dt>
      <dd className="font-medium wrap-anywhere">{children}</dd>
    </div>
  );
}

function AccountStatus({ status }: { status: string }) {
  const { t } = useLocale();
  if (status === 'ACTIVE') return null;
  return (
    <span className="block">
      <span className="text-critical">▲</span> {t.review.accountFlag(status)}
    </span>
  );
}

/** A barra vai de zero ao valor observado: a parte cinza cabe no limite, a colorida é o excesso. */
function Reason({ reason, currency }: { reason: RiskReason; currency: string }) {
  const { t, f } = useLocale();
  const { label, description } = t.review.rules[reason.rule];
  const format = (value: number) =>
    MONEY_RULES.has(reason.rule) ? f.money(value, currency) : t.review.transactions(value);

  return (
    <li>
      <div className="flex items-baseline justify-between gap-4">
        <span className="font-medium">{label}</span>
        <span className="font-medium tabular-nums">{format(reason.observed)}</span>
      </div>
      <div className="mt-1.5 flex h-2 gap-0.5" aria-hidden>
        <div
          className="min-w-1 rounded-l-sm bg-neutral"
          style={{ width: `${(reason.limit / reason.observed) * 100}%` }}
        />
        <div className="min-w-1 flex-1 rounded-r-sm bg-serious" />
      </div>
      <p className="mt-1.5 text-ink-soft">
        {t.review.limit(format(reason.limit), reason.observed / reason.limit, description)}
      </p>
    </li>
  );
}

function Outcome({ review }: { review: ReviewDetail }) {
  const { t } = useLocale();
  const { decision } = review;
  return (
    <div role="status" className="border-t border-line p-5">
      <p className="font-semibold">{t.review.outcome(review.status, decision)}</p>
      {decision && <p className="mt-1 text-ink-soft">{t.review.reason(decision.reason)}</p>}
    </div>
  );
}
