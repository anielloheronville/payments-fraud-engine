import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { TraceId } from '../common/request-trace.js';
import { Analyst, AnalystGuard } from './analyst.guard.js';
import { ReviewDecisionDto, ReviewQueueQuery } from './reviews.dto.js';
import { type ReviewDetail, type ReviewQueue, ReviewsService } from './reviews.service.js';

@Controller('v1')
@UseGuards(AnalystGuard)
export class ReviewsController {
  constructor(private readonly reviews: ReviewsService) {}

  /** Quem é o dono do token; o painel usa esta rota no login. */
  @Get('me')
  me(@Analyst() analyst: string): { name: string } {
    return { name: analyst };
  }

  @Get('reviews')
  queue(@Query() query: ReviewQueueQuery): Promise<ReviewQueue> {
    return this.reviews.queue(query);
  }

  @Get('reviews/:id')
  findOne(@Param('id', ParseUUIDPipe) id: string): Promise<ReviewDetail> {
    return this.reviews.findOne(id);
  }

  @Post('reviews/:id/decision')
  @HttpCode(200)
  decide(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: ReviewDecisionDto,
    @Analyst() analyst: string,
    @TraceId() traceId: string,
  ): Promise<{ id: string; status: string }> {
    return this.reviews.decide(id, body, analyst, traceId);
  }
}
