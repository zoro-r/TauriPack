import NewApiModelAliasConfigModel, { type NewApiModelAlias } from '@/models/NewApiModelAliasConfig';

const modelIdPattern = /^[^\s,\x00-\x1f\x7f]+$/;
const configId = 'new-api';

const getEnvironmentAliases = (): NewApiModelAlias[] => {
  const config = process.env.NEW_API_MODEL_ALIASES?.trim();
  if (!config) return [];

  try {
    const parsed: unknown = JSON.parse(config);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return parseAliasRows(Object.entries(parsed).map(([alias, model]) => ({ alias, model })));
  } catch {
    throw new Error('NEW_API_MODEL_ALIASES 必须是从别名到上游模型 ID 的 JSON 对象，目标不能是另一个别名');
  }
};

const parseAliasRows = (value: unknown): NewApiModelAlias[] => {
  if (!Array.isArray(value)) throw new Error('模型别名必须为列表');
  const names = new Set<string>();
  const rows = value.map((row: Partial<NewApiModelAlias> | null, index): NewApiModelAlias => {
    if (typeof row?.alias !== 'string' || !modelIdPattern.test(row.alias) ||
        typeof row?.model !== 'string' || !modelIdPattern.test(row.model)) {
      throw new Error(`第 ${index + 1} 行请填写有效的别名和模型 ID`);
    }
    if (names.has(row.alias)) throw new Error(`别名 ${row.alias} 重复`);
    names.add(row.alias);
    return { alias: row.alias, model: row.model };
  });
  for (const row of rows) {
    if (names.has(row.model)) throw new Error(`别名 ${row.alias} 必须直接指向上游模型 ID`);
  }
  return rows;
};

export const readNewApiModelAliasConfig = async () => {
  const stored = await NewApiModelAliasConfigModel.findById(configId).lean();
  return stored
    ? { revision: stored.revision, aliases: stored.aliases }
    : { revision: 0, aliases: getEnvironmentAliases() };
};

export const getNewApiModelAliases = async (): Promise<ReadonlyMap<string, string>> => {
  const { aliases } = await readNewApiModelAliasConfig();
  return new Map(aliases.map(({ alias, model }) => [alias, model]));
};

export const saveNewApiModelAliasConfig = async (
  value: { revision?: unknown; aliases?: unknown },
  actorId: string,
  listEnabledModels: () => Promise<string[]>
) => {
  const revision = value.revision;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
    throw new Error('配置版本无效，请重新加载');
  }
  const aliases = parseAliasRows(value.aliases);
  const current = await readNewApiModelAliasConfig();
  const conflictMessage = '配置已被其他管理员更新，请重新加载后再保存';
  if (current.revision !== revision) throw new Error(conflictMessage);

  if (aliases.length) {
    const enabled = new Set(await listEnabledModels());
    const previous = new Map(current.aliases.map(({ alias, model }) => [alias, model]));
    for (const { alias, model } of aliases) {
      if (enabled.has(alias)) throw new Error(`别名 ${alias} 与上游模型 ID 冲突`);
      if (!enabled.has(model) && previous.get(alias) !== model) throw new Error(`模型 ${model} 未在上游启用`);
    }
  }

  try {
    const updated = await NewApiModelAliasConfigModel.findOneAndUpdate(
      { _id: configId, revision },
      { $inc: { revision: 1 }, $set: { aliases, updatedBy: actorId } },
      { new: true, upsert: revision === 0 }
    ).lean();
    if (updated) return { revision: updated.revision, aliases: updated.aliases };
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 11000)) throw error;
  }
  throw new Error(conflictMessage);
};

export const resolveNewApiModel = (body: unknown, aliases: ReadonlyMap<string, string>): unknown => {
  if (!body || typeof body !== 'object' || Array.isArray(body) || !('model' in body)) return body;
  const model = typeof body.model === 'string' ? aliases.get(body.model) : undefined;
  return model ? { ...body, model } : body;
};

export const addNewApiModelAliases = <T>(
  models: T[],
  aliases: ReadonlyMap<string, string>,
  getId: (entry: T) => string | undefined,
  withId: (entry: T, alias: string) => T
): T[] => {
  if (!aliases.size) return models;

  const available = new Map(models.map((model) => [getId(model), model]));
  const additional: T[] = [];
  for (const [alias, upstreamId] of aliases) {
    const upstream = available.get(upstreamId);
    if (upstream !== undefined && !available.has(alias)) additional.push(withId(upstream, alias));
  }
  return additional.length ? [...models, ...additional] : models;
};
