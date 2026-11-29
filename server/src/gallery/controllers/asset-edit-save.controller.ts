import { Body, Controller, Get, Param, Post, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBody, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import {
  AssetEditSaveCapabilitiesDto,
  AssetEditSaveCreateDto,
  AssetEditSaveFileCreateDto,
  AssetEditSaveResponseDto,
} from 'src/dtos/editing.dto.js';
import { ApiTag, Permission, RouteKey } from 'src/enum.js';
import { AssetEditSaveService } from 'src/gallery/services/asset-edit-save.service.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { UUIDParamDto } from 'src/validation.js';

class AssetEditSaveParams extends createZodDto(z.object({ id: z.uuidv4(), operationId: z.uuidv4() })) {}

@ApiTags(ApiTag.Assets)
@Controller(RouteKey.Asset)
export class AssetEditSaveController {
  constructor(private service: AssetEditSaveService) {}

  @Get(':id/edit-save/capabilities')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Get image file save capabilities',
    history: new HistoryBuilder().added('v3.2.0').beta('v3.2.0'),
  })
  getAssetEditSaveCapabilities(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
  ): Promise<AssetEditSaveCapabilitiesDto> {
    return this.service.capabilities(auth, id);
  }

  @Post(':id/edit-save')
  @Authenticated({ permission: Permission.AssetEditCreate })
  @Endpoint({
    summary: 'Save image edits to a new or original file',
    history: new HistoryBuilder().added('v3.2.0').beta('v3.2.0'),
  })
  saveAssetEdits(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: AssetEditSaveCreateDto,
  ): Promise<AssetEditSaveResponseDto> {
    return this.service.create(auth, id, dto);
  }

  @Post(':id/edit-save/file')
  @Authenticated({ permission: Permission.AssetEditCreate })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file', 'mode', 'expectedVersion', 'idempotencyKey'],
      properties: {
        file: { type: 'string', format: 'binary' },
        mode: { type: 'string', enum: ['copy', 'overwrite'] },
        expectedVersion: { type: 'string', format: 'date-time' },
        idempotencyKey: { type: 'string', format: 'uuid' },
      },
    },
  })
  @UseInterceptors(FileInterceptor('file'))
  @Endpoint({
    summary: 'Save a client-rendered image to a new or original file',
    history: new HistoryBuilder().added('v3.2.0').beta('v3.2.0'),
  })
  saveAssetEditFile(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: AssetEditSaveFileCreateDto,
    @UploadedFile() file: Express.Multer.File,
  ): Promise<AssetEditSaveResponseDto> {
    return this.service.createRendered(auth, id, dto, file);
  }

  @Get(':id/edit-save/:operationId')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Get an image file save operation',
    history: new HistoryBuilder().added('v3.2.0').beta('v3.2.0'),
  })
  getAssetEditSave(
    @Auth() auth: AuthDto,
    @Param() { id, operationId }: AssetEditSaveParams,
  ): Promise<AssetEditSaveResponseDto> {
    return this.service.get(auth, id, operationId);
  }
}
