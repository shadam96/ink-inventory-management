"""Phone-number uniqueness for customers.

Two customers sharing a phone number is always a data-entry mistake, so the
API rejects it. Numbers are compared in a normalized form so formatting
differences don't slip past the check: "050-1234567", "0501234567",
"+972 50 123 4567" and "00972501234567" are all the same number.
"""
from typing import Iterable, Optional
from uuid import UUID

from fastapi import HTTPException, status
from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.customer import Customer


def normalize_phone(raw: Optional[str]) -> Optional[str]:
    """Reduce a phone number to its digits, in Israeli national format.

    Returns None when the value holds no digits at all (empty/blank input).
    """
    if not raw:
        return None
    digits = "".join(ch for ch in raw if ch.isdigit())
    if not digits:
        return None
    # International prefix: 00972… / 972… -> 0…
    if digits.startswith("00"):
        digits = digits[2:]
    if digits.startswith("972"):
        digits = "0" + digits[3:]
    return digits


async def ensure_unique_customer_phones(
    db: AsyncSession,
    phones: Iterable[Optional[str]],
    exclude_customer_id: Optional[UUID] = None,
) -> None:
    """Raise if the given phones repeat each other or belong to another
    active customer.

    Deactivated customers are ignored so a soft-deleted record never blocks
    re-adding that customer; reactivating one goes through this check too.
    """
    normalized = [n for n in (normalize_phone(p) for p in phones) if n]
    if not normalized:
        return

    if len(set(normalized)) != len(normalized):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            # Primary and secondary phone are the same number
            detail="הטלפון הראשי והמשני זהים",
        )

    query = select(
        Customer.name, Customer.phone_primary, Customer.phone_secondary
    ).where(
        Customer.is_active.is_(True),
        or_(
            Customer.phone_primary.is_not(None),
            Customer.phone_secondary.is_not(None),
        ),
    )
    if exclude_customer_id is not None:
        query = query.where(Customer.id != exclude_customer_id)

    wanted = set(normalized)
    for name, primary, secondary in (await db.execute(query)).all():
        for existing in (primary, secondary):
            if normalize_phone(existing) in wanted:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    # Phone number X already belongs to customer Y
                    detail=f"מספר הטלפון {existing} כבר משויך ללקוח {name}",
                )
