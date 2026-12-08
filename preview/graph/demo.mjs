const demoPrefix = "graph-demo-v1-";
const minute = 60000;
const focus = "CUS-NETWORK-001";

export function loadGraphDemo(state, { makeTransaction, audit }, clock = Date.now()) {
  if (state.transactions.some(tx => tx.id === `${demoPrefix}001`)) return { generated: 0, root: `CUSTOMER:${focus}` };
  const names = ["Ada Kaya", "Deniz Demir", "Ece Aslan", "Mert Aydin", "Elif Can", "Bora Yilmaz"];
  const customer = number => `CUS-NETWORK-${String(number).padStart(3, "0")}`;
  const name = number => names[number - 1] || `Demo Customer ${number}`;
  const bank = number => `TR90${String(number).padStart(22, "0")}`;
  const time = offset => new Date(clock - (120 - offset) * minute).toISOString();
  let count = 0;

  function add(channel, offset, fields) {
    const at = time(offset);
    const tx = makeTransaction(channel, false, {
      id: `${demoPrefix}${String(++count).padStart(3, "0")}`,
      occurredAt: at, createdAt: at, transactionDate: at, graphRecordedAt: at,
      currency: "TRY", ...fields
    });
    state.transactions.push(tx);
    return tx;
  }

  function transfer(sender, receiver, offset, amount, identity = {}, sharedAccount) {
    return add("WALLET", offset, {
      transactionType: "WALLET_TRANSFER", amount, senderIsCustomer: true, receiverIsCustomer: true,
      senderAccountNumber: customer(sender), receiverAccountNumber: customer(receiver),
      senderAccountHolderName: name(sender), receiverAccountHolderName: name(receiver),
      senderIban: sharedAccount || bank(sender), receiverIban: bank(receiver), graphIdentity: identity
    });
  }

  const shared = { deviceId: "DEV-NETWORK-SHARED", ipAddress: "198.51.100.52" };
  const decided = transfer(1, 2, 10, 8600, shared, bank(91));
  transfer(2, 3, 16, 8400, shared, bank(91));
  transfer(3, 1, 23, 8200, shared, bank(91));
  transfer(4, 1, 27, 3700);
  transfer(5, 1, 32, 1900);
  transfer(1, 3, 37, 4200, shared, bank(91));
  transfer(2, 1, 44, 2800, shared, bank(91));
  transfer(1, 4, 46, 1550, shared, bank(91));
  decided.reviewStatus = "FRAUD";
  decided.decisionBy = "demo.analyst";
  decided.assignedAnalyst = "demo.analyst";
  audit(decided, "demo.analyst", "DECISION", "FRAUD", time(52));

  const card = state.personalCustomers.find(profile => profile.accountNumber === focus)?.cards[0];
  for (const [index, owner] of [1, 2, 3, 1].entries()) {
    add(index % 2 ? "PHYSICAL_POS" : "POS", 55 + index, {
      amount: 1650 + index * 250, merchantId: "MER-NETWORK-001", merchantRef: "MER-NETWORK-001", merchantName: "Meridian Elektronik",
      ccNo: card?.maskedCardNumber || "5100 00** **** 4001",
      graphIdentity: { customerNumber: customer(owner), customerName: name(owner), cardId: card?.id || "CARD-NETWORK-001", merchantId: "MER-NETWORK-001", ...shared }
    });
  }

  for (const owner of [6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18]) {
    const household = owner <= 7 ? { deviceId: "DEV-NETWORK-HOUSEHOLD", ipAddress: "203.0.113.8" } : {};
    add("WALLET", 62 + owner, {
      transactionType: "CASH_IN", amount: 300 + owner * 10, senderIsCustomer: true, receiverIsCustomer: false,
      senderAccountNumber: customer(owner), senderAccountHolderName: name(owner), senderIban: bank(owner), receiverIban: bank(200 + owner), graphIdentity: household
    });
    for (let visit = 0; visit < 2; visit++) {
      add(visit ? "PHYSICAL_POS" : "POS", 82 + owner + visit, {
        amount: 140 + owner * 13 + visit * 10, merchantId: "MER-NETWORK-002", merchantRef: "MER-NETWORK-002", merchantName: "Mahalle Market",
        graphIdentity: { customerNumber: customer(owner), customerName: name(owner), cardId: `CARD-NETWORK-LEGIT-${owner}`, merchantId: "MER-NETWORK-002" }
      });
    }
  }

  return { generated: count, root: `CUSTOMER:${focus}`, confirmedTransactionId: decided.id };
}
