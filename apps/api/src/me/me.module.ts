import { Module } from '@nestjs/common';
import { MeController } from './me.controller.js';
import { MeService } from './me.service.js';
import { WaitlistController } from '../waitlist/waitlist.controller.js';

@Module({ controllers: [MeController, WaitlistController], providers: [MeService] })
export class MeModule {}
