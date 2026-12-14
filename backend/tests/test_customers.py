"""Customer phone-number uniqueness"""
import pytest
from httpx import AsyncClient

from app.services.customer_phones import normalize_phone

URL = "/api/v1/customers"


@pytest.mark.parametrize(
    "raw, expected",
    [
        ("050-1234567", "0501234567"),
        ("050 123 4567", "0501234567"),
        ("+972 50-123-4567", "0501234567"),
        ("00972501234567", "0501234567"),
        ("(03) 555-1234", "035551234"),
        ("", None),
        ("   ", None),
        (None, None),
    ],
)
def test_normalize_phone(raw, expected):
    assert normalize_phone(raw) == expected


async def _create(client: AsyncClient, headers: dict, **fields):
    return await client.post(URL, json={"name": "Customer", **fields}, headers=headers)


@pytest.mark.asyncio
async def test_create_rejects_phone_of_another_customer(client, admin_headers):
    first = await _create(client, admin_headers, name="A", phone_primary="050-1234567")
    assert first.status_code == 201

    # Same number, different formatting, entered as the secondary phone.
    dup = await _create(client, admin_headers, name="B", phone_secondary="+972501234567")
    assert dup.status_code == 409
    assert "A" in dup.json()["detail"]


@pytest.mark.asyncio
async def test_create_rejects_same_primary_and_secondary(client, admin_headers):
    resp = await _create(
        client, admin_headers, phone_primary="050-1234567", phone_secondary="0501234567"
    )
    assert resp.status_code == 400


@pytest.mark.asyncio
async def test_customers_without_phones_are_fine(client, admin_headers):
    assert (await _create(client, admin_headers, name="A")).status_code == 201
    assert (await _create(client, admin_headers, name="B", phone_primary="")).status_code == 201


@pytest.mark.asyncio
async def test_update_rejects_phone_of_another_customer(client, admin_headers):
    await _create(client, admin_headers, name="A", phone_primary="050-1234567")
    b = (await _create(client, admin_headers, name="B", phone_primary="052-7654321")).json()

    resp = await client.put(
        f"{URL}/{b['id']}", json={"phone_secondary": "0501234567"}, headers=admin_headers
    )
    assert resp.status_code == 409


@pytest.mark.asyncio
async def test_update_keeping_own_phone_is_fine(client, admin_headers):
    a = (await _create(client, admin_headers, name="A", phone_primary="050-1234567")).json()

    resp = await client.put(
        f"{URL}/{a['id']}",
        json={"name": "A renamed", "phone_primary": "050 123 4567"},
        headers=admin_headers,
    )
    assert resp.status_code == 200


@pytest.mark.asyncio
async def test_deactivated_customer_does_not_block_but_reactivation_is_checked(
    client, admin_headers
):
    old = (await _create(client, admin_headers, name="Old", phone_primary="050-1234567")).json()
    assert (await client.delete(f"{URL}/{old['id']}", headers=admin_headers)).status_code == 200

    # The number is free again once its holder is deactivated.
    new = await _create(client, admin_headers, name="New", phone_primary="0501234567")
    assert new.status_code == 201

    # ...so bringing the old record back would create a duplicate.
    resp = await client.put(
        f"{URL}/{old['id']}", json={"is_active": True}, headers=admin_headers
    )
    assert resp.status_code == 409
