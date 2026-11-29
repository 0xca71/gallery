import { ConflictException, Injectable } from '@nestjs/common';
import { Insertable, Kysely, Selectable, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { createHash } from 'node:crypto';
import { AssetEditSaveCreateDto, AssetEditSaveMode, AssetEditSaveStatus } from 'src/dtos/editing.dto.js';
import { AlbumUserRole, AssetFileType, AssetType, ChecksumAlgorithm } from 'src/enum.js';
import { transformSavedFace } from 'src/gallery/utils/asset-edit-save.js';
import { DB } from 'src/schema/index.js';
import { AssetEditSaveTable } from 'src/schema/tables/asset-edit-save.table.js';
import { AssetExifTable } from 'src/schema/tables/asset-exif.table.js';
import { AssetFileTable } from 'src/schema/tables/asset-file.table.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { getDimensions } from 'src/utils/asset.util.js';
import { petFacePredicate } from 'src/utils/database.js';

export type AssetEditSaveRow = Selectable<AssetEditSaveTable>;
export type AssetEditSaveSource = { asset: Selectable<AssetTable>; exif: Selectable<AssetExifTable> };
export type AssetEditSaveJournal = {
  inputPath?: string;
  inputFileName?: string;
  inputDigest?: string;
  originalPath: string;
  publishPath: string;
  stagePath: string;
  backupPath: string | null;
  originalDigest: string;
  outputDigest: string;
  resultAssetId: string;
  newFiles: Insertable<AssetFileTable>[];
  oldFiles: string[];
  retiredOriginalPaths?: string[];
  publicationStarted?: boolean;
  originalStat?: { mode: number; uid: number; gid: number; mtime: string; atime: string };
  sidecar?: {
    path: string;
    stagePath: string;
    backupPath: string;
    originalDigest: string;
    outputDigest: string;
    originalStat?: AssetEditSaveJournal['originalStat'];
  };
};

const activeStatuses = [
  AssetEditSaveStatus.Queued,
  AssetEditSaveStatus.Rendering,
  AssetEditSaveStatus.Publishing,
  AssetEditSaveStatus.Processing,
];

@Injectable()
export class AssetEditSaveRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  async getSource(assetId: string): Promise<AssetEditSaveSource | undefined> {
    const asset = await this.db.selectFrom('asset').selectAll().where('id', '=', assetId).executeTakeFirst();
    const exif = await this.db.selectFrom('asset_exif').selectAll().where('assetId', '=', assetId).executeTakeFirst();
    return asset && exif ? { asset, exif } : undefined;
  }

  get(id: string) {
    return this.db.selectFrom('asset_edit_save').selectAll().where('id', '=', id).executeTakeFirst();
  }

  getByKey(ownerId: string, key: string) {
    return this.db
      .selectFrom('asset_edit_save')
      .selectAll()
      .where('ownerId', '=', ownerId)
      .where('idempotencyKey', '=', key)
      .executeTakeFirst();
  }

  create(ownerId: string, assetId: string, dto: AssetEditSaveCreateDto, journal: AssetEditSaveJournal | null = null) {
    return this.db
      .insertInto('asset_edit_save')
      .values({
        ownerId,
        assetId,
        ...dto,
        adjust: dto.adjust ?? null,
        edits: dto.edits as AssetEditSaveTable['edits'],
        journal,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  update(id: string, values: Partial<Pick<AssetEditSaveRow, 'status' | 'resultAssetId' | 'journal' | 'error'>>) {
    return this.db
      .updateTable('asset_edit_save')
      .set(values)
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  getInFlight() {
    return this.db.selectFrom('asset_edit_save').selectAll().where('status', 'in', activeStatuses).execute();
  }

  async hasResult(assetId: string) {
    return !!(await this.db
      .selectFrom('asset_edit_save')
      .select('id')
      .where('resultAssetId', '=', assetId)
      .where('status', 'in', [AssetEditSaveStatus.Processing, AssetEditSaveStatus.Completed])
      .executeTakeFirst());
  }

  async isSaving(assetId: string, includeProcessing = true) {
    return !!(await this.db
      .selectFrom('asset_edit_save')
      .select('id')
      .where('assetId', '=', assetId)
      .where(
        'status',
        'in',
        includeProcessing
          ? activeStatuses
          : activeStatuses.filter((status) => status !== AssetEditSaveStatus.Processing),
      )
      .executeTakeFirst());
  }

  async assertNotSaving(assetId: string) {
    if (await this.isSaving(assetId)) {
      throw new ConflictException('An image save is already in progress');
    }
  }

  async isPathSaving(path: string) {
    return !!(await this.db
      .selectFrom('asset_edit_save')
      .innerJoin('asset', 'asset.id', 'asset_edit_save.assetId')
      .select('asset_edit_save.id')
      .where((eb) =>
        eb.or([
          eb('asset.originalPath', '=', path),
          sql<boolean>`${eb.ref('asset_edit_save.journal')}->>'inputPath' = ${path}`,
          sql<boolean>`${eb.ref('asset_edit_save.journal')}->>'originalPath' = ${path}`,
          sql<boolean>`${eb.ref('asset_edit_save.journal')}->>'publishPath' = ${path}`,
          sql<boolean>`${eb.ref('asset_edit_save.journal')}->'sidecar'->>'path' = ${path}`,
        ]),
      )
      .where('asset_edit_save.status', 'in', activeStatuses)
      .executeTakeFirst());
  }

  async getSavingAssetIds(ids: string[]) {
    if (ids.length === 0) {
      return new Set<string>();
    }
    const rows = await this.db
      .selectFrom('asset_edit_save')
      .select('assetId')
      .where('assetId', 'in', ids)
      .where('status', 'in', activeStatuses)
      .execute();
    return new Set(rows.map((row) => row.assetId));
  }

  async getActiveOriginalPaths() {
    const operations = await this.getInFlight();
    return new Set(
      operations.flatMap((operation) =>
        operation.journal
          ? [operation.journal.inputPath, operation.journal.originalPath, operation.journal.publishPath].filter(
              (path): path is string => !!path,
            )
          : [],
      ),
    );
  }

  async commit(
    operation: AssetEditSaveRow,
    source: AssetEditSaveSource,
    output: {
      path: string;
      filename: string;
      checksum: Buffer;
      size: number;
      width: number;
      height: number;
      modifiedAt: Date;
      thumbhash: Buffer;
      files: Insertable<AssetFileTable>[];
    },
  ): Promise<void> {
    const resultId = operation.journal!.resultAssetId;
    const resultOwnerId = operation.mode === AssetEditSaveMode.Copy ? operation.ownerId : source.asset.ownerId;
    await this.db.transaction().execute(async (trx) => {
      const current = await trx
        .selectFrom('asset')
        .selectAll()
        .where('id', '=', operation.assetId)
        .forUpdate()
        .executeTakeFirst();
      if (
        !current ||
        current.deletedAt ||
        current.isOffline ||
        current.updatedAt.getTime() !== operation.expectedVersion.getTime()
      ) {
        throw new ConflictException('The source asset changed while saving');
      }
      const currentExif = await trx
        .selectFrom('asset_exif')
        .select('updatedAt')
        .where('assetId', '=', current.id)
        .forUpdate()
        .executeTakeFirst();
      if (!currentExif || currentExif.updatedAt.getTime() !== source.exif.updatedAt.getTime()) {
        throw new ConflictException('Source metadata changed during rendering');
      }
      const owner = await trx
        .selectFrom('user')
        .select(['quotaSizeInBytes', 'quotaUsageInBytes'])
        .where('id', '=', resultOwnerId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const usageDelta =
        operation.mode === AssetEditSaveMode.Copy
          ? output.size
          : current.isExternal
            ? 0
            : output.size - Number(source.exif.fileSizeInByte ?? 0);
      if (
        owner.quotaSizeInBytes !== null &&
        Number(owner.quotaUsageInBytes) + Math.max(0, usageDelta) > Number(owner.quotaSizeInBytes)
      ) {
        throw new ConflictException('Quota has been exceeded');
      }
      if (usageDelta !== 0) {
        await trx
          .updateTable('user')
          .set((eb) => ({
            quotaUsageInBytes: eb.fn<number>('greatest', [eb.val(0), eb('quotaUsageInBytes', '+', usageDelta)]),
          }))
          .where('id', '=', resultOwnerId)
          .execute();
      }
      if (operation.mode === AssetEditSaveMode.Copy) {
        await trx
          .insertInto('asset')
          .values({
            id: resultId,
            ownerId: resultOwnerId,
            libraryId: null,
            originalPath: output.path,
            originalFileName: output.filename,
            checksum: output.checksum,
            checksumAlgorithm: ChecksumAlgorithm.sha1File,
            type: AssetType.Image,
            fileCreatedAt: current.fileCreatedAt,
            localDateTime: current.localDateTime,
            fileModifiedAt: output.modifiedAt,
            visibility: current.visibility,
            width: output.width,
            height: output.height,
            thumbhash: output.thumbhash,
          })
          .execute();
        const { assetId: _assetId, updatedAt: _updatedAt, updateId: _updateId, ...exif } = source.exif;
        await trx
          .insertInto('asset_exif')
          .values({
            ...exif,
            assetId: resultId,
            orientation: '1',
            exifImageWidth: output.width,
            exifImageHeight: output.height,
            fileSizeInByte: output.size,
            // Keep the source colour-space marker. The rendered HEIC is already the client's
            // final file, so forcing sRGB here would make an HDR/P3 original look downgraded in
            // metadata even though its uploaded bytes remain intact.
            colorspace: source.exif.colorspace ?? 'srgb',
            dateTimeOriginal: source.exif.dateTimeOriginal ?? current.fileCreatedAt,
            lockedProperties: [
              ...new Set([...(source.exif.lockedProperties ?? []), 'dateTimeOriginal', 'timeZone'] as const),
            ],
          })
          .execute();
        await trx
          .insertInto('tag_asset')
          .columns(['assetId', 'tagId'])
          .expression(
            trx
              .selectFrom('tag_asset')
              .innerJoin('tag', 'tag.id', 'tag_asset.tagId')
              .select((eb) => [eb.val(resultId).as('assetId'), 'tagId'])
              .where('assetId', '=', current.id)
              .where('tag.userId', '=', resultOwnerId)
              .where('tag.value', 'not like', 'Auto/%'),
          )
          .onConflict((oc) => oc.doNothing())
          .execute();
        await trx
          .insertInto('album_asset')
          .columns(['assetId', 'albumId'])
          .expression(
            trx
              .selectFrom('album_asset')
              .innerJoin('album_user', 'album_user.albumId', 'album_asset.albumId')
              .select((eb) => [eb.val(resultId).as('assetId'), 'album_asset.albumId'])
              .where('album_asset.assetId', '=', current.id)
              .where('album_user.userId', '=', resultOwnerId)
              .where('album_user.role', 'in', [AlbumUserRole.Owner, AlbumUserRole.Editor]),
          )
          .onConflict((oc) => oc.doNothing())
          .execute();
        // Copy only the result owner's own favorite; the overlay trigger maintains the owner projection.
        await trx
          .insertInto('asset_favorite')
          .columns(['assetId', 'userId'])
          .expression(
            trx
              .selectFrom('asset_favorite')
              .select((eb) => [eb.val(resultId).as('assetId'), 'userId'])
              .where('assetId', '=', current.id)
              .where('userId', '=', resultOwnerId),
          )
          .onConflict((oc) => oc.doNothing())
          .execute();
      } else {
        await trx
          .updateTable('asset')
          .set({
            originalPath: output.path,
            originalFileName: output.filename,
            fileModifiedAt: output.modifiedAt,
            width: output.width,
            height: output.height,
            thumbhash: output.thumbhash,
            duplicateId: null,
            ...(!current.isExternal && { checksum: output.checksum, checksumAlgorithm: ChecksumAlgorithm.sha1File }),
            ...(current.isExternal &&
              current.checksumAlgorithm === ChecksumAlgorithm.sha1Path &&
              output.path !== current.originalPath && {
                checksum: createHash('sha1').update(`path:${output.path}`).digest(),
              }),
          })
          .where('id', '=', current.id)
          .execute();
        if (!current.isExternal) {
          await trx.deleteFrom('asset_duplicate_checksum').where('assetId', '=', current.id).execute();
        }
        await trx
          .updateTable('asset_exif')
          .set({
            orientation: '1',
            exifImageWidth: output.width,
            exifImageHeight: output.height,
            fileSizeInByte: output.size,
            colorspace: source.exif.colorspace ?? 'srgb',
          })
          .where('assetId', '=', current.id)
          .execute();
        await trx.deleteFrom('asset_edit').where('assetId', '=', current.id).execute();
        await trx.deleteFrom('asset_image_adjust').where('assetId', '=', current.id).execute();
        await trx.updateTable('asset').set({ isEdited: false }).where('id', '=', current.id).execute();
        // Client-rendered files have arbitrary pixel geometry, so existing face boxes cannot be
        // transformed from the server-side edit list. Clear them and let face detection rebuild
        // from the published bytes. Parameter edits keep the historical box transformation.
        if (operation.journal?.inputPath) {
          await trx.deleteFrom('asset_face').where('assetId', '=', current.id).execute();
        } else {
          await trx.deleteFrom('asset_face').where('assetId', '=', current.id).where(petFacePredicate).execute();
          const faces = await trx
            .selectFrom('asset_face')
            .selectAll()
            .where('assetId', '=', current.id)
            .where('deletedAt', 'is', null)
            .execute();
          const dimensions = getDimensions(source.exif);
          for (const face of faces) {
            const transformed = transformSavedFace(face, operation.edits, dimensions);
            if (transformed) {
              await trx
                .updateTable('asset_face')
                .set({ ...transformed, isVisible: true })
                .where('id', '=', face.id)
                .execute();
            } else {
              await trx.deleteFrom('asset_face').where('id', '=', face.id).execute();
            }
          }
        }
        await trx
          .deleteFrom('face_search')
          .where('faceId', 'in', trx.selectFrom('asset_face').select('id').where('assetId', '=', current.id))
          .execute();
        await trx.deleteFrom('asset_ocr').where('assetId', '=', current.id).execute();
        await trx.deleteFrom('ocr_search').where('assetId', '=', current.id).execute();
        await trx.deleteFrom('smart_search').where('assetId', '=', current.id).execute();
        await trx
          .deleteFrom('tag_asset')
          .where('assetId', '=', current.id)
          .where(
            'tagId',
            'in',
            trx.selectFrom('tag').select('id').where('userId', '=', current.ownerId).where('value', 'like', 'Auto/%'),
          )
          .execute();
        await trx.deleteFrom('asset_quality').where('assetId', '=', current.id).execute();
        await trx.deleteFrom('asset_spatial_scene').where('assetId', '=', current.id).execute();
        await trx
          .deleteFrom('asset_file')
          .where('assetId', '=', current.id)
          .where('type', 'in', [AssetFileType.Thumbnail, AssetFileType.Preview, AssetFileType.FullSize])
          .execute();
      }
      await trx.insertInto('asset_file').values(output.files).execute();
      await trx
        .insertInto('asset_job_status')
        .values({
          assetId: resultId,
          metadataExtractedAt: new Date(),
          facesRecognizedAt: null,
          ocrAt: null,
          duplicatesDetectedAt: null,
        })
        .onConflict((oc) =>
          oc.column('assetId').doUpdateSet({
            metadataExtractedAt: new Date(),
            facesRecognizedAt: null,
            ocrAt: null,
            duplicatesDetectedAt: null,
          }),
        )
        .execute();
      await trx
        .insertInto('asset_job_status_gallery')
        .values({
          assetId: resultId,
          petsDetectedAt: null,
          classifiedAt: null,
          qualityAnalyzedAt: null,
          videoFacesSampledAt: null,
          videoPetsSampledAt: null,
        })
        .onConflict((oc) =>
          oc.column('assetId').doUpdateSet({
            petsDetectedAt: null,
            classifiedAt: null,
            qualityAnalyzedAt: null,
            videoFacesSampledAt: null,
            videoPetsSampledAt: null,
          }),
        )
        .execute();
      await trx
        .updateTable('asset_edit_save')
        .set({ status: AssetEditSaveStatus.Processing, resultAssetId: resultId })
        .where('id', '=', operation.id)
        .execute();
    });
  }
}
