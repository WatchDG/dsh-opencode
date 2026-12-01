import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { normalizeConfig } from '../lib/config.js'
import { planAvailability, planDelete, planImport } from '../lib/import-store.js'

const settings = normalizeConfig({
  targets: ['opencode-go', 'opencode'],
  models: [
    { id: 'glm-5.2', name: 'GLM-5.2', api: 'openai-completions', source: 'opencode-go', contextWindow: 200000 },
    { id: 'old-model', name: 'Old', api: 'openai-completions', source: 'opencode' },
  ],
})

describe('import store', () => {
  it('merges into the stored catalogue instead of replacing it', () => {
    const plan = planImport(
      {
        models: [
          { id: 'glm-5.2', name: 'GLM-5.2', api: 'openai-completions', source: 'opencode-go', contextWindow: 1000000 },
          { id: 'new-model', name: 'New', api: 'anthropic-messages', source: 'opencode-go' },
        ],
      },
      settings,
    )
    assert.equal(plan.added, 1)
    assert.equal(plan.updated, 1)
    // The stored model the selection does not name survives untouched.
    assert.equal(plan.kept, 1)
    assert.deepEqual(plan.models.map((model) => model.id), ['glm-5.2', 'old-model', 'new-model'])
    assert.equal(plan.models.find((model) => model.id === 'old-model').name, 'Old')
    assert.deepEqual(plan.skipped, [])
  })

  it('keeps every stored model when the selection is empty', () => {
    const plan = planImport({ models: [] }, settings)
    assert.equal(plan.added, 0)
    assert.equal(plan.updated, 0)
    assert.equal(plan.kept, 2)
    assert.deepEqual(plan.models.map((model) => model.id), ['glm-5.2', 'old-model'])
    assert.deepEqual(plan.skipped, [])
  })

  it('fills a missing base URL from the gateway and protocol, and a missing source', () => {
    const plan = planImport(
      {
        models: [
          { id: 'neo', api: 'openai-responses' },
          { id: 'anthropic-one', api: 'anthropic-messages', source: 'unknown-gateway' },
        ],
      },
      settings,
    )
    // Two stored rows come first; the imported ones append in submitted order.
    const byId = new Map(plan.models.map((model) => [model.id, model]))
    assert.equal(byId.get('neo').source, 'opencode-go')
    assert.equal(byId.get('neo').baseURL, 'https://opencode.ai/inference/go/v1')
    assert.equal(byId.get('anthropic-one').source, 'opencode-go')
    assert.equal(byId.get('anthropic-one').baseURL, 'https://opencode.ai/inference/go')
  })

  it('keeps new rows in the submitted order, after the stored ones, and drops invalid rows with a reason', () => {
    const plan = planImport(
      {
        models: [
          { id: 'z-model', api: 'openai-completions' },
          { id: 'broken' },
          { id: 'a-model', api: 'openai-responses' },
        ],
      },
      settings,
    )
    // Stored rows keep their place; new ids append in the submitted order.
    assert.deepEqual(plan.models.map((model) => model.id), ['glm-5.2', 'old-model', 'z-model', 'a-model'])
    assert.equal(plan.skipped.length, 1)
    assert.match(plan.skipped[0].reason, /invalid row/)
  })

  it('enables newly imported models and keeps a previously disabled one disabled', () => {
    const stored = normalizeConfig({
      targets: ['opencode-go'],
      models: [
        { id: 'kept-off', name: 'Kept off', api: 'openai-completions', source: 'opencode-go', enabled: false },
        { id: 'kept-on', name: 'Kept on', api: 'openai-completions', source: 'opencode-go' },
      ],
    })
    const plan = planImport(
      {
        models: [
          { id: 'kept-off', api: 'openai-completions' },
          { id: 'kept-on', api: 'openai-completions' },
          { id: 'new-model', api: 'openai-responses' },
          { id: 'explicitly-off', api: 'openai-completions', enabled: false },
        ],
      },
      stored,
    )
    const byId = new Map(plan.models.map((model) => [model.id, model]))
    assert.equal(byId.get('kept-off').enabled, false)
    assert.equal(byId.get('kept-on').enabled, true)
    assert.equal(byId.get('new-model').enabled, true)
    assert.equal(byId.get('explicitly-off').enabled, false)
    assert.equal(plan.enabled, 2)
  })

  it('captures the catalogue statement as the reset-to-defaults snapshot', () => {
    const plan = planImport(
      {
        models: [
          {
            id: 'glm-5.2',
            name: 'GLM-5.2',
            api: 'openai-completions',
            contextWindow: 1000000,
            maxTokens: 131072,
            source: 'opencode-go',
          },
        ],
      },
      normalizeConfig({ targets: ['opencode-go'] }),
    )
    assert.deepEqual(plan.models[0].defaults, {
      name: 'GLM-5.2',
      api: 'openai-completions',
      baseURL: 'https://opencode.ai/inference/go/v1',
      contextWindow: 1000000,
      maxTokens: 131072,
      input: ['text'],
    })
    assert.equal(plan.models[0].contextWindow, 1000000)
  })

  it('tolerates a missing body without failing and without deleting', () => {
    const plan = planImport(undefined, settings)
    assert.equal(plan.models.length, 2)
    assert.equal(plan.kept, 2)
    assert.equal(plan.added, 0)
    assert.deepEqual(plan.skipped, [])
  })

  it('marks a stored model the catalogue no longer advertises as unavailable', () => {
    const stored = normalizeConfig({
      targets: ['opencode-go'],
      models: [
        { id: 'still-there', name: 'Still there', api: 'openai-completions', source: 'opencode-go' },
        { id: 'gone', name: 'Gone', api: 'openai-completions', source: 'opencode-go', enabled: false },
      ],
    })
    const plan = planAvailability(stored.models, { advertised: ['still-there'] })
    assert.deepEqual(plan.marked, ['gone'])
    assert.deepEqual(plan.restored, [])
    assert.equal(plan.available, 1)
    assert.equal(plan.unavailable, 1)
    const gone = plan.models.find((model) => model.id === 'gone')
    // Only the flag changes: the row keeps its interface, capacities and enabled state.
    assert.equal(gone.available, false)
    assert.equal(gone.enabled, false)
    assert.equal(gone.api, 'openai-completions')
    assert.equal(plan.models.length, 2)

    // A later fetch that advertises it again restores the flag.
    const back = planAvailability(plan.models, { advertised: ['still-there', 'gone'] })
    assert.deepEqual(back.marked, [])
    assert.deepEqual(back.restored, ['gone'])
    assert.equal(back.models.every((model) => model.available === true), true)

    assert.throws(() => planAvailability(stored.models, {}), /must name the advertised model ids/)
    // An already-matching flag is not reported as a change.
    const unchanged = planAvailability(back.models, { advertised: ['still-there', 'gone'] })
    assert.equal(unchanged.marked.length + unchanged.restored.length, 0)
  })

  it('deletes only the named models and nothing else', () => {
    const stored = normalizeConfig({
      targets: ['opencode-go'],
      models: [
        { id: 'a', name: 'A', api: 'openai-completions', source: 'opencode-go' },
        { id: 'b', name: 'B', api: 'openai-completions', source: 'opencode-go' },
        { id: 'c', name: 'C', api: 'openai-completions', source: 'opencode-go' },
      ],
    })
    const plan = planDelete(stored.models, { ids: ['b'] })
    assert.deepEqual(plan.deletedIds, ['b'])
    assert.deepEqual(plan.deleted, [{ id: 'b', name: 'B' }])
    assert.deepEqual(plan.models.map((model) => model.id), ['a', 'c'])
    assert.equal(plan.total, 2)

    assert.throws(() => planDelete(stored.models, {}), /must name the model ids/)
    assert.throws(() => planDelete(stored.models, { ids: [] }), /names no model id/)
    assert.throws(() => planDelete(stored.models, { ids: ['absent'] }), /no imported model "absent"/)
  })
})
