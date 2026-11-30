"""Document generation service for delivery notes and reports"""
import io
from datetime import date, datetime
from decimal import Decimal
from typing import List, Optional
from uuid import UUID

from reportlab.lib import colors
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import getSampleStyleSheet, ParagraphStyle
from reportlab.lib.units import mm
from reportlab.platypus import (
    SimpleDocTemplate,
    Table,
    TableStyle,
    Paragraph,
    Spacer,
    Image,
)
from reportlab.lib.enums import TA_RIGHT, TA_CENTER, TA_LEFT
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.models.delivery_note import DeliveryNote, DeliveryNoteItem, DeliveryNoteStatus
from app.models.customer import Customer
from app.models.batch import Batch, BatchStatus
from app.models.item import Item
from app.models.movement import Movement, MovementType
from app.models.user import User
from app.services.sequence_service import generate_sequential_number
from app.services.pdf_letterhead import LETTERHEAD_TOP_MARGIN, draw_letterhead
from app.services.pdf_text import (
    FONT_NAME,
    FONT_NAME_BOLD,
    register_pdf_fonts,
    shape,
    shape_paragraph,
)


# Delivery note lifecycle: draft -> issued -> delivered -> invoiced, with
# cancellation possible until the goods are delivered.
ALLOWED_STATUS_TRANSITIONS = {
    DeliveryNoteStatus.DRAFT: {DeliveryNoteStatus.ISSUED, DeliveryNoteStatus.CANCELLED},
    DeliveryNoteStatus.ISSUED: {DeliveryNoteStatus.DELIVERED, DeliveryNoteStatus.CANCELLED},
    DeliveryNoteStatus.DELIVERED: {DeliveryNoteStatus.INVOICED},
    DeliveryNoteStatus.INVOICED: set(),
    DeliveryNoteStatus.CANCELLED: set(),
}


class DocumentService:
    """Service for generating PDF documents"""

    def __init__(self, db: AsyncSession):
        self.db = db

    async def generate_delivery_note_number(self) -> str:
        """Generate unique delivery note number: DN-YYMMDD-XXXX"""
        return await generate_sequential_number(
            self.db, DeliveryNote.delivery_note_number, "DN", pad_width=4
        )
    
    async def create_delivery_note(
        self,
        customer_id: UUID,
        items: List[dict],  # [{"batch_id": UUID, "quantity": Decimal}]
        user_id: UUID,
        is_consignment: bool = False,
        notes: Optional[str] = None,
        issue_date: Optional[date] = None,
        location_ids: Optional[List[UUID]] = None,
    ) -> DeliveryNote:
        """Create a new delivery note.

        location_ids restricts which batches may be put on it (staff
        location-scoping) - a batch elsewhere is reported as not found.
        None means unrestricted.
        """
        # Validate customer
        result = await self.db.execute(
            select(Customer).where(Customer.id == customer_id)
        )
        customer = result.scalar_one_or_none()
        if not customer:
            raise ValueError("לקוח לא נמצא")
        
        # Generate DN number
        dn_number = await self.generate_delivery_note_number()
        
        # Create delivery note
        delivery_note = DeliveryNote(
            delivery_note_number=dn_number,
            customer_id=customer_id,
            created_by=user_id,
            status=DeliveryNoteStatus.DRAFT,
            is_consignment=is_consignment,
            notes=notes,
            issue_date=issue_date or date.today(),
        )
        
        self.db.add(delivery_note)
        await self.db.flush()
        
        # Add items
        requested: dict = {}
        for item_data in items:
            # Get batch to find item_id
            batch_query = select(Batch).where(Batch.id == item_data["batch_id"])
            if location_ids is not None:
                batch_query = batch_query.where(Batch.location_id.in_(location_ids))
            result = await self.db.execute(batch_query)
            batch = result.scalar_one_or_none()
            if not batch:
                raise ValueError(f"אצווה לא נמצאה: {item_data['batch_id']}")
            if batch.status != BatchStatus.ACTIVE or batch.expiration_date < date.today():
                raise ValueError(f"אצווה {batch.batch_number} אינה זמינה למשלוח")  # Batch not available for delivery
            requested[batch.id] = requested.get(batch.id, Decimal("0")) + Decimal(str(item_data["quantity"]))
            if requested[batch.id] > batch.quantity_available:
                raise ValueError(
                    f"כמות לא מספיקה באצווה {batch.batch_number}. "
                    f"זמין: {batch.quantity_available}, נדרש: {requested[batch.id]}"
                )
            
            dn_item = DeliveryNoteItem(
                delivery_note_id=delivery_note.id,
                item_id=batch.item_id,
                batch_id=item_data["batch_id"],
                quantity=item_data["quantity"],
            )
            self.db.add(dn_item)
        
        await self.db.flush()
        return delivery_note
    
    async def get_delivery_note_with_details(
        self,
        delivery_note_id: UUID
    ) -> Optional[DeliveryNote]:
        """Get delivery note with all related data"""
        result = await self.db.execute(
            select(DeliveryNote)
            .options(
                selectinload(DeliveryNote.customer),
                selectinload(DeliveryNote.created_by_user),
                selectinload(DeliveryNote.items)
                .selectinload(DeliveryNoteItem.item),
                selectinload(DeliveryNote.items)
                .selectinload(DeliveryNoteItem.batch),
            )
            .where(DeliveryNote.id == delivery_note_id)
        )
        return result.scalar_one_or_none()
    
    async def generate_delivery_note_pdf(
        self,
        delivery_note_id: UUID
    ) -> bytes:
        """Generate PDF for a delivery note"""
        dn = await self.get_delivery_note_with_details(delivery_note_id)
        if not dn:
            raise ValueError("תעודת משלוח לא נמצאה")

        register_pdf_fonts()

        # Create PDF buffer
        buffer = io.BytesIO()

        # Create document
        doc = SimpleDocTemplate(
            buffer,
            pagesize=A4,
            rightMargin=20*mm,
            leftMargin=20*mm,
            topMargin=LETTERHEAD_TOP_MARGIN,
            bottomMargin=20*mm,
        )

        # Styles
        styles = getSampleStyleSheet()

        # Custom styles for RTL Hebrew support. Every style has to name a
        # DejaVu face explicitly - the stylesheet defaults are Helvetica,
        # which has no Hebrew glyphs.
        title_style = ParagraphStyle(
            'Title',
            parent=styles['Heading1'],
            fontName=FONT_NAME_BOLD,
            fontSize=18,
            alignment=TA_CENTER,
            spaceAfter=20,
        )

        header_style = ParagraphStyle(
            'Header',
            parent=styles['Normal'],
            fontName=FONT_NAME,
            fontSize=12,
            alignment=TA_RIGHT,
        )

        # Build document elements
        elements = []

        # Title
        if dn.is_consignment:
            title = "תעודת משלוח - העברה לקונסיגנציה"
        else:
            title = "תעודת משלוח"
        elements.append(Paragraph(shape(title), title_style))
        elements.append(Spacer(1, 10*mm))

        # Header info. Value column first, label column second: the table is
        # laid out left-to-right, so putting the label last lands it against
        # the right margin where a Hebrew reader looks for it.
        header_data = [
            [shape(dn.delivery_note_number), shape("מספר תעודה:")],
            [shape(dn.issue_date.strftime("%d/%m/%Y") if dn.issue_date else ""), shape("תאריך:")],
            [shape(dn.customer.name if dn.customer else ""), shape("לקוח:")],
            [shape(dn.customer.address if dn.customer and dn.customer.address else ""), shape("כתובת:")],
            [shape(dn.customer.contact_person if dn.customer and dn.customer.contact_person else ""), shape("איש קשר:")],
        ]

        header_table = Table(header_data, colWidths=[120*mm, 40*mm])
        header_table.setStyle(TableStyle([
            ('FONTNAME', (0, 0), (-1, -1), FONT_NAME),
            ('FONTSIZE', (0, 0), (-1, -1), 10),
            ('ALIGN', (0, 0), (-1, -1), 'RIGHT'),
            ('BOTTOMPADDING', (0, 0), (-1, -1), 5),
        ]))
        elements.append(header_table)
        elements.append(Spacer(1, 10*mm))

        # Items table, columns ordered right-to-left: the row number sits in
        # the rightmost column and the unit in the leftmost.
        items_header = ["יח'", "כמות", "תפוגה", "אצווה", "תיאור", "מק\"ט", "#"]
        items_data = [[shape(cell) for cell in items_header]]

        for i, item in enumerate(dn.items, 1):
            items_data.append([
                shape(item.item.unit_of_measure if item.item else ""),
                f"{item.quantity:.2f}",
                item.batch.expiration_date.strftime("%d/%m/%Y") if item.batch else "",
                shape(item.batch.batch_number if item.batch else ""),
                shape(item.item.name if item.item else ""),
                shape(item.item.sku if item.item else ""),
                str(i),
            ])

        # Add total row
        total_qty = sum(item.quantity for item in dn.items)
        items_data.append(["", f"{total_qty:.2f}", shape("סה\"כ:"), "", "", "", ""])

        items_table = Table(
            items_data,
            # Sums to the 170 mm content width so the table lines up with the
            # letterhead; the header row repeats when the table spans pages.
            colWidths=[13*mm, 20*mm, 22*mm, 30*mm, 50*mm, 25*mm, 10*mm],
            repeatRows=1,
        )
        items_table.setStyle(TableStyle([
            ('FONTNAME', (0, 0), (-1, -1), FONT_NAME),
            ('FONTNAME', (0, 0), (-1, 0), FONT_NAME_BOLD),
            ('FONTSIZE', (0, 0), (-1, -1), 9),
            ('ALIGN', (0, 0), (-1, -1), 'RIGHT'),
            ('ALIGN', (0, 0), (-1, 0), 'CENTER'),
            ('ALIGN', (1, 1), (1, -1), 'CENTER'),
            ('BACKGROUND', (0, 0), (-1, 0), colors.lightgrey),
            ('GRID', (0, 0), (-1, -2), 0.5, colors.black),
            ('LINEABOVE', (0, -1), (2, -1), 1, colors.black),
            ('FONTSIZE', (0, -1), (2, -1), 10),
            ('TOPPADDING', (0, 0), (-1, -1), 5),
            ('BOTTOMPADDING', (0, 0), (-1, -1), 5),
        ]))
        elements.append(items_table)
        elements.append(Spacer(1, 15*mm))

        # Notes
        if dn.notes:
            elements.append(Paragraph(
                shape_paragraph(f"הערות: {dn.notes}", FONT_NAME, 12, doc.width),
                header_style,
            ))
            elements.append(Spacer(1, 10*mm))

        # Signature area, mirrored to read right-to-left like the rest
        sig_data = [
            ["_________________", shape("תאריך:"), "_________________", shape("חתימת מקבל:")],
            ["", "", "_________________", shape("שם מקבל:")],
        ]
        sig_table = Table(sig_data, colWidths=[50*mm, 25*mm, 50*mm, 30*mm])
        sig_table.setStyle(TableStyle([
            ('FONTNAME', (0, 0), (-1, -1), FONT_NAME),
            ('FONTSIZE', (0, 0), (-1, -1), 10),
            ('ALIGN', (0, 0), (-1, -1), 'RIGHT'),
            ('TOPPADDING', (0, 0), (-1, -1), 10),
        ]))
        elements.append(sig_table)

        # Footer
        elements.append(Spacer(1, 20*mm))
        footer_text = f"הופק על ידי: {dn.created_by_user.full_name if dn.created_by_user else ''}"
        elements.append(Paragraph(
            shape_paragraph(footer_text, FONT_NAME, 12, doc.width),
            header_style,
        ))

        # Build PDF
        doc.build(elements, onFirstPage=draw_letterhead, onLaterPages=draw_letterhead)

        # Get PDF bytes
        pdf_bytes = buffer.getvalue()
        buffer.close()

        return pdf_bytes
    
    async def get_dispatch_movements(self, reference_number: str) -> List[Movement]:
        """Fetch the DISPATCH movements that make up a picking dispatch,
        with everything a pick-note PDF needs already loaded."""
        result = await self.db.execute(
            select(Movement)
            .options(
                selectinload(Movement.batch).selectinload(Batch.item),
                selectinload(Movement.user),
            )
            .where(
                Movement.reference_number == reference_number,
                Movement.movement_type == MovementType.DISPATCH,
            )
            .order_by(Movement.timestamp)
        )
        return list(result.scalars().all())

    async def generate_pick_note_pdf(self, reference_number: str) -> bytes:
        """Generate a pick note (תעודת ליקוט) PDF directly from the
        DISPATCH movements sharing this reference number - an internal
        warehouse confirmation of what was picked, not tied to a customer
        (see generate_delivery_note_pdf for the customer-facing document)."""
        movements = await self.get_dispatch_movements(reference_number)
        if not movements:
            raise ValueError(f"לא נמצא ליקוט עם מספר אסמכתא {reference_number}")

        register_pdf_fonts()

        buffer = io.BytesIO()
        doc = SimpleDocTemplate(
            buffer,
            pagesize=A4,
            rightMargin=20 * mm,
            leftMargin=20 * mm,
            topMargin=LETTERHEAD_TOP_MARGIN,
            bottomMargin=20 * mm,
        )

        styles = getSampleStyleSheet()
        title_style = ParagraphStyle(
            'Title', parent=styles['Heading1'], fontName=FONT_NAME_BOLD,
            fontSize=18, alignment=TA_CENTER, spaceAfter=20,
        )
        header_style = ParagraphStyle(
            'Header', parent=styles['Normal'], fontName=FONT_NAME,
            fontSize=12, alignment=TA_RIGHT,
        )

        elements = [Paragraph(shape("תעודת ליקוט"), title_style), Spacer(1, 10 * mm)]

        picker = movements[0].user.full_name if movements[0].user else ""
        header_data = [
            [shape(reference_number), shape("מספר אסמכתא:")],
            [movements[0].timestamp.strftime("%d/%m/%Y %H:%M"), shape("תאריך:")],
            [shape(picker), shape("לוקט על ידי:")],
        ]
        header_table = Table(header_data, colWidths=[120 * mm, 40 * mm])
        header_table.setStyle(TableStyle([
            ('FONTNAME', (0, 0), (-1, -1), FONT_NAME),
            ('FONTSIZE', (0, 0), (-1, -1), 10),
            ('ALIGN', (0, 0), (-1, -1), 'RIGHT'),
            ('BOTTOMPADDING', (0, 0), (-1, -1), 5),
        ]))
        elements.append(header_table)
        elements.append(Spacer(1, 10 * mm))

        # Columns ordered right-to-left, row number in the rightmost column.
        items_header = ["יח'", "כמות", "אצווה", "תיאור", "מק\"ט", "#"]
        items_data = [[shape(cell) for cell in items_header]]
        total_qty = Decimal("0")
        for i, movement in enumerate(movements, 1):
            batch = movement.batch
            item = batch.item if batch else None
            items_data.append([
                shape(item.unit_of_measure if item else ""),
                f"{movement.quantity:.2f}",
                shape(batch.batch_number if batch else ""),
                shape(item.name if item else ""),
                shape(item.sku if item else ""),
                str(i),
            ])
            total_qty += movement.quantity

        items_data.append(["", f"{total_qty:.2f}", shape("סה\"כ:"), "", "", ""])

        items_table = Table(
            items_data,
            # Sums to the 170 mm content width (see generate_delivery_note_pdf).
            colWidths=[15 * mm, 20 * mm, 30 * mm, 65 * mm, 30 * mm, 10 * mm],
            repeatRows=1,
        )
        items_table.setStyle(TableStyle([
            ('FONTNAME', (0, 0), (-1, -1), FONT_NAME),
            ('FONTNAME', (0, 0), (-1, 0), FONT_NAME_BOLD),
            ('FONTSIZE', (0, 0), (-1, -1), 9),
            ('ALIGN', (0, 0), (-1, -1), 'RIGHT'),
            ('ALIGN', (0, 0), (-1, 0), 'CENTER'),
            ('ALIGN', (1, 1), (1, -1), 'CENTER'),
            ('BACKGROUND', (0, 0), (-1, 0), colors.lightgrey),
            ('GRID', (0, 0), (-1, -2), 0.5, colors.black),
            ('LINEABOVE', (0, -1), (2, -1), 1, colors.black),
            ('FONTSIZE', (0, -1), (2, -1), 10),
            ('TOPPADDING', (0, 0), (-1, -1), 5),
            ('BOTTOMPADDING', (0, 0), (-1, -1), 5),
        ]))
        elements.append(items_table)

        doc.build(elements, onFirstPage=draw_letterhead, onLaterPages=draw_letterhead)
        pdf_bytes = buffer.getvalue()
        buffer.close()
        return pdf_bytes

    async def update_delivery_note_status(
        self,
        delivery_note_id: UUID,
        new_status: DeliveryNoteStatus,
    ) -> DeliveryNote:
        """Update delivery note status"""
        result = await self.db.execute(
            select(DeliveryNote).where(DeliveryNote.id == delivery_note_id)
        )
        dn = result.scalar_one_or_none()
        
        if not dn:
            raise ValueError("תעודת משלוח לא נמצאה")
        
        if new_status != dn.status:
            if new_status not in ALLOWED_STATUS_TRANSITIONS.get(dn.status, set()):
                raise ValueError(
                    f"לא ניתן לעבור מסטטוס {dn.status.value} ל-{new_status.value}"
                )  # Cannot change status from X to Y
        dn.status = new_status
        
        if new_status == DeliveryNoteStatus.ISSUED and not dn.issue_date:
            dn.issue_date = date.today()
        
        if new_status == DeliveryNoteStatus.DELIVERED and not dn.delivery_date:
            dn.delivery_date = date.today()
        
        await self.db.flush()
        return dn
