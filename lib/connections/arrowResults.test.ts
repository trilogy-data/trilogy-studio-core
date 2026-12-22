import { describe, it, expect } from 'vitest'
import {
  Decimal,
  Field,
  Int32,
  List,
  Table,
  Utf8,
  makeData,
  makeVector,
  vectorFromArray,
} from 'apache-arrow'
import { arrowBatchesToResults } from './arrowResults'
import { ARRAY_IMPLICIT_COLUMN } from './constants'
import { ColumnType } from '../editors/results'

function listTable(childName: string): Table {
  const ints = vectorFromArray(
    [[1, 2], null, []],
    new List(new Field(childName, new Int32(), true)),
  )
  const strs = vectorFromArray(
    [['a'], ['b', 'c'], null],
    new List(new Field(childName, new Utf8(), true)),
  )
  return new Table({ ints, strs })
}

describe('arrowBatchesToResults lists', () => {
  // DuckDB names the list child `l`, Arrow's default is `item`, and
  // Databricks/Spark use `element`. All must decode the same way.
  it.each(['l', 'item', 'element'])('decodes lists whose child field is %s', (childName) => {
    const results = arrowBatchesToResults(listTable(childName).batches as any)
    expect(results.headers.get('ints')?.type).toBe(ColumnType.ARRAY)
    expect(results.data.map((r) => r.ints)).toEqual([
      [{ [ARRAY_IMPLICIT_COLUMN]: 1 }, { [ARRAY_IMPLICIT_COLUMN]: 2 }],
      null,
      [],
    ])
    expect(results.data.map((r) => r.strs)).toEqual([
      [{ [ARRAY_IMPLICIT_COLUMN]: 'a' }],
      [{ [ARRAY_IMPLICIT_COLUMN]: 'b' }, { [ARRAY_IMPLICIT_COLUMN]: 'c' }],
      null,
    ])
  })
})

// Four little-endian 32-bit words of a two's-complement 128-bit integer.
function decimalWords(values: bigint[]): Uint32Array {
  const words = new Uint32Array(values.length * 4)
  values.forEach((value, row) => {
    const unsigned = BigInt.asUintN(128, value)
    for (let word = 0; word < 4; word += 1) {
      words[row * 4 + word] = Number((unsigned >> BigInt(32 * word)) & 0xffffffffn)
    }
  })
  return words
}

describe('arrowBatchesToResults decimals', () => {
  it('keeps the sign of a negative DECIMAL', () => {
    // DECIMAL(10,3), as DuckDB returns round(longitude, 3).
    const raw = [-79688n, 43467n, 0n, -1n, 179999n, -180000n]
    const type = new Decimal(3, 10, 128)
    const lon = makeVector(makeData({ type, length: raw.length, data: decimalWords(raw) }))
    const results = arrowBatchesToResults(new Table({ lon }).batches as any)
    expect(results.headers.get('lon')?.type).toBe(ColumnType.FLOAT)
    expect(results.data.map((r) => r.lon)).toEqual([-79.688, 43.467, 0, -0.001, 179.999, -180])
  })
})
