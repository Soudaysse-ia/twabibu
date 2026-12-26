import { Controller, Delete, HttpCode, Param, ParseUUIDPipe, Put, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser, PatientGuard } from '../auth/auth.guard.js';
import type { SessionUser } from '../auth/auth.types.js';
import { WaitlistService } from './waitlist.service.js';

@ApiTags('me')
@Controller('v1/me/appointments/:id/waitlist')
@UseGuards(PatientGuard)
export class WaitlistController {
  constructor(private readonly waitlist: WaitlistService) {}

  @Put()
  @HttpCode(200)
  @ApiOperation({ summary: 'Être prévenu par e-mail si un créneau plus tôt se libère pour ce rendez-vous (liste d’attente).' })
  join(@CurrentUser() user: SessionUser, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.waitlist.join(user, id);
  }

  @Delete()
  @HttpCode(200)
  @ApiOperation({ summary: 'Ne plus être prévenu pour ce rendez-vous.' })
  leave(@CurrentUser() user: SessionUser, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.waitlist.leave(user, id);
  }
}
