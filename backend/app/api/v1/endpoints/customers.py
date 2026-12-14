"""Customer endpoints"""
from typing import Optional
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query, status
from sqlalchemy import func, select
from sqlalchemy.orm import selectinload

from app.api.deps import CurrentUser, DbSession, ManagerUser
from app.models.customer import Customer, CustomerMachine
from app.schemas.customer import CustomerCreate, CustomerResponse, CustomerUpdate
from app.schemas.common import PaginatedResponse, MessageResponse
from app.services.customer_phones import ensure_unique_customer_phones

router = APIRouter()


@router.get("", response_model=PaginatedResponse[CustomerResponse])
async def list_customers(
    db: DbSession,
    current_user: CurrentUser,
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    search: Optional[str] = None,
    is_active: Optional[bool] = True,
    is_vmi: Optional[bool] = None,
) -> PaginatedResponse[CustomerResponse]:
    """List all customers"""
    query = select(Customer).options(selectinload(Customer.machines))

    if search:
        search_filter = f"%{search}%"
        query = query.where(
            (Customer.name.ilike(search_filter)) |
            (Customer.email.ilike(search_filter))
        )

    if is_active is not None:
        query = query.where(Customer.is_active == is_active)

    if is_vmi is not None:
        query = query.where(Customer.is_vmi_customer == is_vmi)

    # Count total
    count_query = select(func.count()).select_from(query.subquery())
    total = (await db.execute(count_query)).scalar() or 0

    # Paginate
    query = query.offset((page - 1) * page_size).limit(page_size)
    result = await db.execute(query)
    customers = result.scalars().unique().all()
    
    pages = (total + page_size - 1) // page_size if total > 0 else 1
    
    return PaginatedResponse(
        items=[CustomerResponse.model_validate(c) for c in customers],
        total=total,
        page=page,
        page_size=page_size,
        pages=pages,
    )


@router.post("", response_model=CustomerResponse, status_code=status.HTTP_201_CREATED)
async def create_customer(
    customer_data: CustomerCreate,
    db: DbSession,
    current_user: ManagerUser,
) -> CustomerResponse:
    """Create a new customer"""
    payload = customer_data.model_dump()
    machines_data = payload.pop("machines", []) or []

    await ensure_unique_customer_phones(
        db, (payload.get("phone_primary"), payload.get("phone_secondary"))
    )

    customer = Customer(**payload)
    for m in machines_data:
        customer.machines.append(CustomerMachine(**m))

    db.add(customer)
    await db.commit()

    # Refresh with machines loaded
    result = await db.execute(
        select(Customer)
        .where(Customer.id == customer.id)
        .options(selectinload(Customer.machines))
    )
    customer = result.scalar_one()

    return CustomerResponse.model_validate(customer)


@router.get("/{customer_id}", response_model=CustomerResponse)
async def get_customer(
    customer_id: UUID,
    db: DbSession,
    current_user: CurrentUser,
) -> CustomerResponse:
    """Get customer by ID"""
    result = await db.execute(
        select(Customer)
        .where(Customer.id == customer_id)
        .options(selectinload(Customer.machines))
    )
    customer = result.scalar_one_or_none()

    if customer is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="לקוח לא נמצא",  # Customer not found
        )

    return CustomerResponse.model_validate(customer)


@router.put("/{customer_id}", response_model=CustomerResponse)
async def update_customer(
    customer_id: UUID,
    customer_data: CustomerUpdate,
    db: DbSession,
    current_user: ManagerUser,
) -> CustomerResponse:
    """Update a customer"""
    result = await db.execute(
        select(Customer)
        .where(Customer.id == customer_id)
        .options(selectinload(Customer.machines))
    )
    customer = result.scalar_one_or_none()

    if customer is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="לקוח לא נמצא",
        )

    update_data = customer_data.model_dump(exclude_unset=True)
    machines_data = update_data.pop("machines", None)

    # Validate the phones the customer will end up with (sent values over
    # stored ones), but only while it is active: an inactive record never
    # conflicts, and reactivating it is checked here like any other edit.
    if update_data.get("is_active", customer.is_active):
        await ensure_unique_customer_phones(
            db,
            (
                update_data.get("phone_primary", customer.phone_primary),
                update_data.get("phone_secondary", customer.phone_secondary),
            ),
            exclude_customer_id=customer.id,
        )

    for field, value in update_data.items():
        setattr(customer, field, value)

    # Replace the machine list when the client explicitly sent one.
    if machines_data is not None:
        customer.machines.clear()
        for m in machines_data:
            customer.machines.append(CustomerMachine(**m))

    await db.commit()

    result = await db.execute(
        select(Customer)
        .where(Customer.id == customer.id)
        .options(selectinload(Customer.machines))
    )
    customer = result.scalar_one()

    return CustomerResponse.model_validate(customer)


@router.delete("/{customer_id}", response_model=MessageResponse)
async def delete_customer(
    customer_id: UUID,
    db: DbSession,
    current_user: ManagerUser,
) -> MessageResponse:
    """Deactivate a customer (soft delete)"""
    result = await db.execute(
        select(Customer).where(Customer.id == customer_id)
    )
    customer = result.scalar_one_or_none()
    
    if customer is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="לקוח לא נמצא",
        )
    
    customer.is_active = False
    await db.commit()
    
    return MessageResponse(
        message=f"לקוח {customer.name} הושבת בהצלחה",  # Customer deactivated successfully
        success=True,
    )


