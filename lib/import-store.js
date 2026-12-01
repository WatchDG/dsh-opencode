/**
 * dsh-opencode — turn the dialog's import rows into the stored model catalogue.
 *
 * Pure planning: validate the submitted rows, fill the fields the dialog may
 * omit, and merge them into the models already stored. An import never removes
 * a model: a stored row that the submitted selection does not name is kept
 * as-is, and deleting a model is the separate `planDelete` operation.
 */

import {
  PROTOCOLS,
  baseUrlFor,
  endpointOf,
  normalizeDefaults,
  normalizeModel,
  normalizeModels,
} from './config.js'

/** Comparable fields of one stored model row. */
const FIELDS = ['name', 'api', 'baseURL', 'contextWindow', 'maxTokens', 'input', 'source', 'enabled', 'available', 'defaults']

/** Whether two model rows describe the same import target. */
function sameModel(left, right) {
  for (const field of FIELDS) {
    const before = left[field]
    const after = right[field]
    if (Array.isArray(before) || Array.isArray(after)) {
      const a = Array.isArray(before) ? [...before].sort() : []
      const b = Array.isArray(after) ? [...after].sort() : []
      if (a.length !== b.length || a.some((value, index) => value !== b[index])) return false
      continue
    }
    if (
      (before !== null && typeof before === 'object') ||
      (after !== null && typeof after === 'object')
    ) {
      if (JSON.stringify(before ?? null) !== JSON.stringify(after ?? null)) return false
      continue
    }
    if (before !== after) return false
  }
  return true
}

/**
 * Plan one import.
 *
 * The submitted rows are merged into the stored catalogue: a named model is
 * added or refreshed, and every stored model the submission does not name keeps
 * its stored values untouched. Nothing is removed — deletion is
 * {@link planDelete}, a separate operation the user triggers per model.
 *
 * @param {unknown} payload Request body: `{ models: ImportRow[] }`.
 * @param {ReturnType<import('./config.js').normalizeConfig>} settings
 * @returns {{
 *   models: Array<ReturnType<typeof normalizeModel>>,
 *   added: number,
 *   updated: number,
 *   kept: number,
 *   skipped: Array<{ id: string, reason: string }>,
 * }}
 */
export function planImport(payload, settings) {
  const source = payload !== null && typeof payload === 'object' ? payload : {}
  const incoming = Array.isArray(source.models) ? source.models : []
  const previous = new Map(settings.models.map((model) => [model.id, model]))
  const skipped = []
  const imported = []
  for (const raw of incoming) {
    const model = normalizeModel(raw)
    if (model === undefined) {
      skipped.push({
        id: typeof raw?.id === 'string' ? raw.id : '',
        reason: `invalid row (needs a model id and one of ${PROTOCOLS.join(', ')})`,
      })
      continue
    }
    const target = settings.targets.includes(model.source) ? model.source : settings.targets[0]
    const root = endpointOf(settings, target) ?? ''
    // An import keeps a previously disabled model disabled unless the row states
    // `enabled` explicitly; a newly imported model is enabled.
    const previouslyDisabled = previous.get(model.id)?.enabled === false
    const keepEnabled = typeof raw?.enabled === 'boolean' ? raw.enabled : !previouslyDisabled
    const baseURL = model.baseURL ?? baseUrlFor(root, model.api)
    // The row as it arrives is the catalogue's statement: it becomes the
    // reset-to-defaults snapshot, while the effective fields may later be
    // overridden through the per-model settings endpoint.
    const defaults =
      normalizeDefaults(raw?.defaults) ??
      normalizeDefaults({
        name: model.name,
        api: model.api,
        baseURL,
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
        input: model.input,
      })
    imported.push(
      normalizeModel({
        ...model,
        source: target,
        baseURL,
        enabled: keepEnabled,
        // A model the user imports is by definition advertised again.
        available: true,
        ...(defaults === undefined ? {} : { defaults }),
      }),
    )
  }
  const fresh = normalizeModels(imported)
  const freshById = new Map(fresh.map((model) => [model.id, model]))
  const previousIds = new Set(previous.keys())
  // Stored rows first (a re-import refreshes them in place), then new rows in
  // the submitted order — so the manage list keeps its familiar ordering.
  const store = normalizeModels([
    ...settings.models.map((model) => freshById.get(model.id) ?? model),
    ...fresh.filter((model) => !previousIds.has(model.id)),
  ])
  let added = 0
  let updated = 0
  for (const model of store) {
    const before = previous.get(model.id)
    if (before === undefined) added += 1
    else if (!sameModel(before, model)) updated += 1
  }
  let kept = 0
  for (const id of previousIds) if (!freshById.has(id)) kept += 1
  const enabled = store.filter((model) => model.enabled !== false).length
  return { models: store, added, updated, kept, skipped, enabled }
}

/**
 * Mark stored models the current gateway listing no longer advertises.
 *
 * Only the availability flag changes: an unavailable model keeps its stored
 * interface, capacities and overrides, stays imported and stays enabled (so a
 * temporary listing failure does not silently empty the picker). The user
 * removes it with {@link planDelete} when it is really gone.
 *
 * @param {Array<ReturnType<typeof normalizeModel>>} models Stored catalogue.
 * @param {unknown} payload Request body `{ advertised: string[] }`.
 * @returns {{
 *   models: Array<ReturnType<typeof normalizeModel>>,
 *   available: number,
 *   unavailable: number,
 *   marked: string[],
 *   restored: string[],
 * }}
 */
export function planAvailability(models, payload) {
  const source = payload !== null && typeof payload === 'object' ? payload : {}
  if (!Array.isArray(source.advertised)) {
    const error = new Error('the request body must name the advertised model ids: { advertised: string[] }')
    error.code = 'INVALID_AVAILABILITY'
    throw error
  }
  const advertised = new Set(source.advertised.filter((id) => typeof id === 'string' && id.length > 0))
  const marked = []
  const restored = []
  const next = models.map((model) => {
    const available = advertised.has(model.id)
    if (available === (model.available !== false)) return model
    if (available) restored.push(model.id)
    else marked.push(model.id)
    return { ...model, available }
  })
  return {
    models: next,
    available: next.filter((model) => model.available !== false).length,
    unavailable: next.filter((model) => model.available === false).length,
    marked,
    restored,
  }
}

/** A delete failure the HTTP layer answers with 400. */
function invalidDelete(message) {
  const error = new Error(message)
  error.code = 'INVALID_DELETE'
  return error
}

/**
 * Plan the deletion of stored models — the only operation that removes rows.
 *
 * Payload form: `{ ids: string[] }`. Every id must be imported; the response
 * names what was deleted and what is still stored.
 *
 * @param {Array<ReturnType<typeof normalizeModel>>} models Stored catalogue.
 * @param {unknown} payload
 * @returns {{
 *   models: Array<ReturnType<typeof normalizeModel>>,
 *   deleted: Array<{ id: string, name: string }>,
 *   deletedIds: string[],
 *   total: number,
 * }}
 */
export function planDelete(models, payload) {
  const source = payload !== null && typeof payload === 'object' ? payload : {}
  const requested = Array.isArray(source.ids) ? source.ids : undefined
  if (requested === undefined) {
    throw invalidDelete('the request body must name the model ids to delete: { ids: string[] }')
  }
  const ids = new Set(requested.filter((id) => typeof id === 'string' && id.trim().length > 0).map((id) => id.trim()))
  if (ids.size === 0) throw invalidDelete('the request names no model id to delete')
  const unknown = [...ids].filter((id) => !models.some((model) => model.id === id))
  if (unknown.length > 0) {
    throw invalidDelete(`no imported model "${unknown[0]}"`)
  }
  const deleted = models.filter((model) => ids.has(model.id)).map((model) => ({ id: model.id, name: model.name }))
  const next = models.filter((model) => !ids.has(model.id))
  return {
    models: next,
    deleted,
    deletedIds: deleted.map((model) => model.id),
    total: next.length,
  }
}
