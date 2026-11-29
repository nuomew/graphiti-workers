/**
 * Driver factory resolving Cloudflare Hyperdrive binding or MySQL 5.7 URI
 * (configured via Web Console runtime config or Worker `MYSQL_URI` secret).
 */

import type { Env } from '../types/env.js';
import { getMaxVectorScanRows } from '../types/env.js';
import type { GraphStorageDriver } from './interface.js';
import { MySQL57GraphDriver } from './mysql57.js';

export function hasDatabaseConfig(env: Env): boolean {
  return Boolean(env.HYPERDRIVE?.connectionString || env.MYSQL_URI?.trim());
}

export function createDriverFromEnv(env: Env): GraphStorageDriver {
  const connectionString = env.HYPERDRIVE?.connectionString ?? env.MYSQL_URI?.trim();
  if (connectionString) {
    return new MySQL57GraphDriver({
      connectionString,
      maxVectorScanRows: getMaxVectorScanRows(env),
    });
  }
  throw new Error(
    '尚未配置 MySQL 5.7 数据库连接。请前往控制台「配置」页签填写数据库地址并保存，或在 Cloudflare Worker 中配置 MYSQL_URI / HYPERDRIVE。',
  );
}
