import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { validateEnv } from './config.js';
import { GatewayController } from './gateway.controller.js';
import { ShardClient } from './shard-client.js';

@Module({
  imports: [ConfigModule.forRoot({ isGlobal: true, validate: validateEnv })],
  controllers: [GatewayController],
  providers: [ShardClient],
})
export class AppModule {}
