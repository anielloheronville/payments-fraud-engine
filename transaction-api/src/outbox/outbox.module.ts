import { Module } from '@nestjs/common';
import { Outbox } from '@payments/shared';
import { OutboxRelay } from './outbox-relay.js';

@Module({ providers: [Outbox, OutboxRelay], exports: [Outbox] })
export class OutboxModule {}
