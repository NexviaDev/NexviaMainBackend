import { randomUUID } from "node:crypto";

export async function issuePracticeOrder(orders, orderId, adminId) {
  const order = await orders.findOne({ _id: orderId });
  if (!order) return { error: "주문을 찾을 수 없습니다.", status: 404 };
  if (order.state !== "paid") return { error: "결제 완료된 테스트 주문만 발행할 수 있습니다.", status: 409 };
  if (order.issuedAt && !order.practiceCodes?.length)
    return { error: "발행한 코드가 모두 삭제되었습니다. 새 주문으로 발행해 주세요.", status: 409 };
  if (order.practiceCodes?.length) return { ok: true, alreadyIssued: true };
  if (!Number.isInteger(order.quantity) || order.quantity < 1 || order.quantity > 50)
    return { error: "주문 수량을 확인해 주세요.", status: 400 };
  const codes = Array.from({ length: order.quantity }, () => `TEST-${randomUUID().toUpperCase()}`);
  const issued = await orders.findOneAndUpdate(
    { _id: orderId, state: "paid", issuedAt: null, "practiceCodes.0": { $exists: false } },
    { $set: { practiceCodes: codes, issuedAt: new Date(), issuedBy: adminId } },
    { returnDocument: "after" },
  );
  if (issued) return { ok: true };
  const current = await orders.findOne({ _id: orderId });
  if (current?.state === "paid" && current.practiceCodes?.length) return { ok: true, alreadyIssued: true };
  return { error: "주문 상태가 변경되었습니다. 새로고침해 주세요.", status: 409 };
}
