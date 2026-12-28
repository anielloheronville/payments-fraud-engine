import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';

export interface OutboxEvent {
  topic: string;
  /** Divisão que vai consumir o evento. Sem valor, é a mesma que o gravou. */
  destinationShard?: number;
  messageKey: string;
  eventType: string;
  eventVersion: string;
  traceId: string | null;
  payload: Record<string, unknown>;
}

@Injectable()
export class Outbox {
  /**
   * Grava os eventos com o mesmo `client` da mudança de estado, para que tudo seja confirmado
   * junto ou nada seja. O envio ao Kafka fica com o relay da Transaction API, que publica os
   * eventos de todos os serviços na ordem em que foram gravados.
   */
  async enqueue(client: PoolClient, ...events: OutboxEvent[]): Promise<void> {
    await client.query(
      `INSERT INTO outbox_events
         (topic, destination_shard, message_key, event_type, event_version, trace_id, payload)
       SELECT topic, destination_shard, message_key, event_type, event_version, trace_id, payload
         FROM unnest($1::text[], $2::smallint[], $3::text[], $4::text[], $5::text[], $6::text[],
                     $7::jsonb[])
              WITH ORDINALITY
              AS e (topic, destination_shard, message_key, event_type, event_version, trace_id,
                    payload, position)
        ORDER BY position`,
      [
        events.map((event) => event.topic),
        events.map((event) => event.destinationShard ?? null),
        events.map((event) => event.messageKey),
        events.map((event) => event.eventType),
        events.map((event) => event.eventVersion),
        events.map((event) => event.traceId),
        events.map((event) => JSON.stringify(event.payload)),
      ],
    );
  }
}
