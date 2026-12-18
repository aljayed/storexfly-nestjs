import { Controller, Get } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { StorefrontSession } from '../../common/decorators/storefront-session.decorator';
import type { AccountPrincipal } from '../../common/types/principal';
import { BuyerService } from './buyer.service';
/** Storefront projection of the signed-in account. */
@StorefrontSession()
@ApiTags('buyer')
@Controller('buyer/auth')
export class BuyerAuthController {
  constructor(private readonly buyers: BuyerService) {}

  @ApiBearerAuth()
  @Get('me')
  @ApiOperation({ summary: 'Account: current storefront session' })
  async me(@CurrentUser() user: AccountPrincipal) {
    const row = await this.buyers.findById(user.id);
    return row ? this.buyers.me(row) : null;
  }
}
