import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { type Api, ApiError, type Decision, type ReviewDetail, type TransactionType } from './api';

const MIN_REASON = 5;
const COMMON_REASONS: Record<TransactionType, string[]> = {
  PURCHASE: [
    'Cliente confirmou a compra',
    'Compatível com o histórico da conta',
    'Cliente não reconhece a compra',
    'Padrão de teste de cartão',
  ],
  PIX: [
    'Cliente confirmou o Pix',
    'Compatível com o histórico da conta',
    'Cliente não reconhece o Pix',
    'Suspeita de golpe',
  ],
};

interface Props {
  review: ReviewDetail;
  api: Api;
  onDecided: (id: string, status: string) => Promise<void>;
  onConflict: () => void;
}

export function DecisionForm({ review, api, onDecided, onConflict }: Props) {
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
        <span className="font-semibold">Motivo da decisão</span>
        <span className="text-ink-soft"> (obrigatório, fica na auditoria)</span>
        <textarea
          rows={2}
          maxLength={500}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          className="mt-1.5 block w-full resize-none rounded-lg border border-neutral bg-page px-3 py-2"
        />
      </label>
      <div className="flex flex-wrap gap-2">
        {COMMON_REASONS[review.type].map((text) => (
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
          <span className="text-critical">▲</span> {decision.error.message}
        </p>
      )}
      <div className="grid grid-cols-2 gap-3">
        <button
          disabled={blocked}
          onClick={() => decision.mutate('REJECT')}
          className="rounded-lg bg-reject px-4 py-2.5 font-semibold text-white disabled:opacity-40"
        >
          Rejeitar pagamento
        </button>
        <button
          disabled={blocked}
          onClick={() => decision.mutate('APPROVE')}
          className="rounded-lg bg-approve px-4 py-2.5 font-semibold text-white disabled:opacity-40"
        >
          Aprovar pagamento
        </button>
      </div>
    </div>
  );
}
