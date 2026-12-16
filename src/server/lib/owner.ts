import { eq, isNull, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type { Response } from 'express';

export type OwnerId = number | null;

export function ownerMatch(column: AnyPgColumn, ownerId: OwnerId): SQL {
  return ownerId === null ? isNull(column) : eq(column, ownerId);
}

export function getOwnerId(res: Response): OwnerId {
  const value = res.locals.userId as number | null | undefined;
  return typeof value === 'number' ? value : null;
}
