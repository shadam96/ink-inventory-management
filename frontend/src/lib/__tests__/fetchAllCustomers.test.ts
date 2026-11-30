import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../api', () => ({ customersApi: { list: vi.fn() } }))

import { customersApi } from '../api'
import { fetchAllCustomers } from '../fetchAllCustomers'

const c = (id: string, name: string) => ({ id, name })

describe('fetchAllCustomers', () => {
  beforeEach(() => vi.clearAllMocks())

  it('walks every page and returns customers sorted by name', async () => {
    vi.mocked(customersApi.list)
      .mockResolvedValueOnce({ items: [c('2', 'Zed'), c('1', 'Bob')], pages: 2 } as never)
      .mockResolvedValueOnce({ items: [c('3', 'Alice')], pages: 2 } as never)
    const all = await fetchAllCustomers()
    expect(all.map((x) => x.name)).toEqual(['Alice', 'Bob', 'Zed'])
    expect(customersApi.list).toHaveBeenCalledTimes(2)
  })
})
