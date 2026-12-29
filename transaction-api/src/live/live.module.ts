import { Module } from '@nestjs/common';
import { KafkaQueueReader } from './kafka-queues.js';
import { LiveController } from './live.controller.js';
import { LiveService } from './live.service.js';

@Module({
  controllers: [LiveController],
  providers: [LiveService, KafkaQueueReader],
})
export class LiveModule {}
