import { check, type Leg, type Plan, type State, type Ticket } from './desk-plan.ts';

export function checkDeskDirectionalBook(input: {
  plan: Plan; state: State; ticket: Ticket; hedgeMode: boolean;
  positions: { positionSide: string; quantity: number }[];
  orders: { clientOrderId?: string; positionSide?: string }[];
  peer?: Leg; peerClientIds: string[];
}) {
  const {plan:p,state:s,ticket:t,positions,orders,peer}=input;
  const directional=p.strategy?.exitPolicy?.model==='QUICK_TREND_15M';
  const own=positions.filter(x=>x.positionSide===t.side),other=positions.filter(x=>x.positionSide!==t.side);
  check(!other.length||input.hedgeMode,'单向模式不能保留反向仓，本次未下单');
  if(!t.close&&other.length)check(directional&&other.length===1&&peer&&peer.side!==t.side&&peer.left===other[0].quantity,'反向仓未匹配同策略DESK，禁止接管或覆盖');
  check(orders.every(o=>
    t.close&&s.ticket&&!s.ticket.close&&o.clientOrderId===s.ticket.id ||
    directional&&input.hedgeMode&&o.positionSide===(t.side==='LONG'?'SHORT':'LONG')&&input.peerClientIds.includes(o.clientOrderId??'')
  ),'币安已有未归属的同方向挂单');
  check((t.close||(p.entryGrid&&t.key==="ADD"))?own.length===1&&own[0].quantity===s.leg?.left:own.length===0,'币安当前方向的实际持仓与计划不符');
}
