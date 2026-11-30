import { customersApi, type Customer } from './api'

// Every active customer, sorted by name, for customer dropdowns. GET
// /customers caps page_size at 100 (and defaults to 20), so a single
// request silently drops every customer past the first page.
export async function fetchAllCustomers(): Promise<Customer[]> {
  const byId = new Map<string, Customer>()
  for (let page = 1; ; page++) {
    const response = await customersApi.list({ page, page_size: 100 })
    for (const customer of response.items ?? []) byId.set(customer.id, customer)
    if (page >= (response.pages ?? 1)) break
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name))
}
