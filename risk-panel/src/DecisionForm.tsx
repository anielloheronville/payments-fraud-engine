import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { type Api, ApiError, type Decision, explain, type ReviewDetail } from './api';
import { useLocale } from './language';

const MIN_REASON = 5;

interface Props {
  review: ReviewDetail;
  api: Api;
  onDecided: (id: string, status: string) => Promise<void>;
  onConflict: () => void;
}

export function DecisionForm({ review, api, onDecided, onConflict }: Props) {
  const { t } = useLocale();
  const [reason, setReason] = useState('');
  const decision = useMutation({
    mutationFn: (choice: Decision) => api.decide(review.id, choice, reason.trim()),
    onSuccess: ({ id, status }) => onDecided(id, status),
    // 409: outro analista decidiu antes. Recarregar mostra quem foi e o motivo.
    onError: (error) => {
      if (error instanceof ApiError && error.status === 409) onConflict();
    },
  });
  const blocked = decision.isPending || decision.isSuccess || reason.trim().length < MIN_REASON;

  return (
    <div className="space-y-3 border-t border-line p-5">
      <label className="block">
        <span className="font-semibold">{t.review.reasonLabel}</span>
        <span className="text-ink-soft">{t.review.reasonNote}</span>
        <textarea
          rows={2}
          maxLength={500}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          className="mt-1.5 block w-full resize-none rounded-lg border border-neutral bg-page px-3 py-2"
        />
      </label>
      <div className="flex flex-wrap gap-2">
        {t.review.commonReasons[review.type].map((text) => (
          <button
            key={text}
            onClick={() => setReason(text)}
            className="rounded-full border border-line px-3 py-1 text-ink-soft hover:text-ink"
          >
            {text}
          </button>
        ))}
      </div>
      {decision.isError && (
        <p role="alert" className="font-medium">
          <span className="text-critical">▲</span> {explain(decision.error, t)}
        </p>
      )}
      <div className="grid grid-cols-2 gap-3">
        <button
          disabled={blocked}
          onClick={() => decision.mutate('REJECT')}
          className="rounded-lg bg-reject px-4 py-2.5 font-semibold text-white disabled:opacity-40"
        >
          {t.review.reject}
        </button>
        <button
          disabled={blocked}
          onClick={() => decision.mutate('APPROVE')}
          className="rounded-lg bg-approve px-4 py-2.5 font-semibold text-white disabled:opacity-40"
        >
          {t.review.approve}
        </button>
      </div>
    </div>
  );
}
