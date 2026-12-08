import { createHash } from "node:crypto";

const HOUR = 3600000;
const DAY = 24 * HOUR;
const epoch = Date.UTC(2025, 0, 6);
const channels = ["WALLET", "POS", "PHYSICAL_POS"];
const fraudScenarios = ["account_takeover", "card_testing", "coordinated_sharing", "mule_network", "suspicious_transfers", "merchant_abuse", "cross_channel_activity"];
const round = value => Math.round(value * 100) / 100;
const iso = time => new Date(time).toISOString();
const digest = value => createHash("sha256").update(value).digest("hex");

export function datasetConfiguration(input = {}) {
  const { size = 1800, seed = 20261208, fraudRate = .13 } = input;
  if (input.adaptive === true) {
    if (!Number.isInteger(size) || size < 600 || size > 50000) throw new Error("Adaptive datasets require 600–50,000 transactions.");
    if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error("Seed must be a 32-bit unsigned integer.");
    if (!Number.isFinite(fraudRate) || fraudRate < .005 || fraudRate > .35) throw new Error("Adaptive fraud share must be between 0.5% and 35%.");
    const start = input.start == null ? epoch : Date.parse(input.start);
    if (!Number.isFinite(start)) throw new Error("Invalid synthetic experiment start.");
    return { size, seed, fraudRate, adaptive: true, start: iso(start), version: "synthetic-cohorts-2" };
  }
  if (!Number.isInteger(size) || size < 600 || size > 6000) throw new Error("Dataset size must be an integer between 600 and 6000.");
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error("Seed must be a 32-bit unsigned integer.");
  if (typeof fraudRate !== "number" || !Number.isFinite(fraudRate) || fraudRate < .06 || fraudRate > .35) throw new Error("Fraud share must be between 6% and 35%.");
  return { size, seed, fraudRate, version: "synthetic-cohorts-1" };
}

function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function createCohorts(count, prefix, rng) {
  return Array.from({ length: count }, (_, index) => {
    const id = digest(`${prefix}:cohort:${index}`).slice(0, 10);
    const businesses = Array.from({ length: 4 }, (_, merchant) => `MER-${id}-${merchant}`);
    const customers = Array.from({ length: 8 }, (_, customer) => ({
      id: `CUS-${id}-${customer}`, typical: 90 * Math.exp(4.2 * rng()), hours: 7 + Math.floor(rng() * 13),
      preferred: channels[Math.floor(rng() * channels.length)], walletAge: 10 + Math.floor(rng() * 1800),
      device: `DEV-${id}-${customer < 2 ? "shared" : customer}`, ip: `198.${18 + (index % 2)}.${parseInt(id.slice(0, 2), 16)}.${customer < 2 ? 9 : customer + 13}`,
      card: `CARD-${id}-${customer}`, account: `TR01${BigInt(`0x${digest(`${id}:bank:${customer}`).slice(0, 18)}`).toString().padStart(22, "0")}`,
      merchant: businesses[1 + Math.floor(rng() * 3)]
    }));
    return { id, businesses, customers };
  });
}

function synthesizeFold(name, count, seed, start, fraudRate, adaptive = false) {
  const salt = `${adaptive ? "adaptive-2:" : ""}${seed}:${name}`;
  const rng = random(parseInt(digest(salt).slice(0, 8), 16));
  const pick = array => array[Math.floor(rng() * array.length)];
  const noise = () => (rng() + rng() + rng() - 1.5) * 2;
  const cohorts = createCohorts(Math.max(3, Math.ceil(count / 120)), salt, rng);
  const fake = Math.round(count * fraudRate);
  const rows = [];
  const tags = [];
  const audits = [];
  let sequence = 0;

  function emit(input) {
    const { cohort, owner, other, event, channel, amount, device, ip, card, merchant, outcome, scenario, label } = input;
    const id = `tx-${digest(`${salt}:event:${sequence++}`).slice(0, 28)}`;
    const delay = Math.round(rng() * 45000);
    const known = event + delay;
    const cashIn = channel === "WALLET" && scenario !== "mule_network" && scenario !== "suspicious_transfers" && rng() < .19;
    const merchantTier = rng();
    const tx = {
      id, channel, occurredAt: iso(event), transactionDate: iso(event), createdAt: iso(known), graphRecordedAt: iso(known),
      transactionType: channel === "WALLET" ? (cashIn ? "CASH_IN" : "WALLET_TRANSFER") : channel === "POS" ? "ECOM_PURCHASE" : "TERMINAL_PURCHASE",
      currency: rng() < .94 ? "TRY" : "USD", amount: round(amount),
      observedOutcome: outcome, bankErrorCode: channel === "WALLET" ? undefined : outcome === "SUCCESS" ? "00" : pick(["05", "51", "54"]),
      threeDs: channel === "POS" && rng() < (label ? .65 : .79), merchantRisk: channel === "WALLET" ? null : merchantTier < .12 ? "HIGH" : merchantTier < .5 ? "MEDIUM" : "LOW",
      graphIdentity: { customerNumber: owner.id, deviceId: device, ipAddress: ip, accountCreatedAt: iso(start - owner.walletAge * DAY),
        ...(channel === "WALLET" ? {} : { merchantId: merchant, cardId: card }) }
    };
    if (adaptive) tx.syntheticCohort = cohort.id;
    if (channel === "WALLET") Object.assign(tx, {
      senderAccountNumber: owner.id, receiverAccountNumber: other.id, senderIsCustomer: true, receiverIsCustomer: true, senderIban: owner.account, receiverIban: other.account,
      senderAccountCreatedDate: iso(start - owner.walletAge * DAY), receiverAccountCreatedDate: iso(start - other.walletAge * DAY), graphTransferRecorded: !cashIn && outcome === "SUCCESS"
    });
    else Object.assign(tx, { merchantId: merchant, merchantRef: merchant, merchantName: `Retailer ${cohort.businesses.indexOf(merchant) + 1}` });
    rows.push(tx);
    tags.push({ id, label, scenario, split: name });
    // Simulated review records are separate, delayed and noisy. The reviewer uses observed fields.
    if (rng() < .18 && (outcome === "FAILED" || amount > 8500 || !tx.threeDs && channel === "POS")) {
      const confirmed = outcome === "FAILED" && rng() < .52 || amount > 17000 && rng() < .48 || rng() < .035;
      audits.push({ id: `${id}-review`, transactionId: id, actor: "synthetic.reviewer", action: "DECISION", detail: confirmed ? "FRAUD" : "NOT_FRAUD",
        createdAt: iso(known + (.4 + rng() * 33) * HOUR) });
    }
  }

  for (let i = 0; i < count - fake; i++) {
    const cohort = pick(cohorts);
    const owner = pick(cohort.customers);
    const other = pick(cohort.customers.filter(person => person !== owner));
    const unusual = rng() < .13;
    const volume = rng() < .35;
    const shared = owner.device.endsWith("shared") && rng() < .8;
    const channel = rng() < .66 ? owner.preferred : pick(channels);
    const event = start + Math.floor(rng() * 9) * DAY + ((owner.hours + noise() * (unusual ? 5 : 2) + 24) % 24) * HOUR + rng() * HOUR;
    const amount = Math.max(6, owner.typical * Math.exp(noise() * .9 + (unusual ? .8 + rng() * 1.9 : 0)));
    emit({ cohort, owner, other, channel, event: Math.round(event), amount, device: unusual && rng() < .28 ? `DEV-${cohort.id}-travel-${i % 7}` : owner.device,
      ip: owner.ip, card: owner.card, merchant: volume ? cohort.businesses[0] : rng() < .65 ? owner.merchant : pick(cohort.businesses),
      outcome: rng() < (unusual ? .19 : .065) ? "FAILED" : "SUCCESS", scenario: unusual ? "legitimate_unusual" : shared ? "legitimate_shared_access" : volume && channel !== "WALLET" ? "legitimate_high_volume_merchant" : "normal_activity", label: 0 });
  }

  let produced = 0;
  let episode = 0;
  while (produced < fake) {
    const scenario = fraudScenarios[episode % fraudScenarios.length];
    const cohort = pick(cohorts);
    const primary = pick(cohort.customers);
    const partners = cohort.customers.filter(person => person !== primary);
    const secondary = pick(partners);
    const tertiary = pick(partners.filter(person => person !== secondary));
    const operations = Math.min(fake - produced, 2 + Math.floor(rng() * 5));
    const origin = start + (1 + Math.floor(rng() * 8)) * DAY + rng() * 22.8 * HOUR;
    let event = origin;
    for (let turn = 0; turn < operations; turn++) {
      event += (rng() < .16 ? 34 : 1 + rng() * 11) * 60000;
      const coordinated = scenario === "coordinated_sharing";
      const mule = scenario === "mule_network";
      const transfers = scenario === "suspicious_transfers";
      const testing = scenario === "card_testing";
      const takeover = scenario === "account_takeover";
      const merchantEvent = scenario === "merchant_abuse";
      const owner = mule || coordinated ? (turn % 3 === 0 ? primary : turn % 3 === 1 ? secondary : tertiary) : primary;
      const other = mule ? owner === primary ? secondary : owner === secondary ? tertiary : primary : owner === secondary ? tertiary : secondary;
      let channel = mule || transfers ? "WALLET" : merchantEvent || testing ? (rng() < .86 ? "POS" : "PHYSICAL_POS") : pick(channels);
      if (scenario === "cross_channel_activity") channel = channels[(turn + episode) % channels.length];
      const amount = testing && rng() < .73 ? 7 + rng() * 460 : Math.max(12, owner.typical * Math.exp(noise() * 1.16 + (rng() < .39 ? 0 : .7 + rng() * 1.85)));
      emit({ cohort, owner, other, channel, event: Math.round(event), amount,
        device: takeover && rng() < .72 || coordinated && rng() < .78 ? `DEV-${cohort.id}-roaming-${episode % 5}` : owner.device,
        ip: coordinated || takeover && rng() < .66 ? `198.19.${episode % 200}.51` : owner.ip,
        card: testing || coordinated && rng() < .65 ? primary.card : owner.card,
        merchant: merchantEvent && rng() < .72 ? cohort.businesses[2] : pick(cohort.businesses),
        outcome: rng() < (testing ? .60 : merchantEvent ? .29 : .11) ? "FAILED" : "SUCCESS", scenario, label: 1 });
    }
    produced += operations;
    episode++;
  }
  return { rows, tags, audits };
}

export function generateDataset(input = {}) {
  const config = datasetConfiguration(input);
  const { size, seed, fraudRate } = config;
  const trainCount = Math.floor(.60 * size);
  const validationCount = Math.floor(.20 * size);
  const partitions = config.adaptive ? [["train", .50], ["calibration", .15], ["stack", .15], ["validation", .10], ["test", .10]] : null;
  let remaining = size;
  const folds = partitions ? partitions.map(([name, fraction], index) => {
    const count = index === partitions.length - 1 ? remaining : Math.floor(size * fraction);
    remaining -= count;
    return synthesizeFold(name, count, seed, Date.parse(config.start) + index * 15 * DAY, fraudRate, true);
  }) : [
    synthesizeFold("train", trainCount, seed, epoch, fraudRate),
    synthesizeFold("validation", validationCount, seed, epoch + 15 * DAY, fraudRate),
    synthesizeFold("test", size - trainCount - validationCount, seed, epoch + 30 * DAY, fraudRate)
  ];
  const transactions = folds.flatMap(fold => fold.rows).sort((a, b) => a.graphRecordedAt.localeCompare(b.graphRecordedAt) || a.id.localeCompare(b.id));
  const annotations = folds.flatMap(fold => fold.tags);
  const audits = folds.flatMap(fold => fold.audits).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const tags = new Map(annotations.map(annotation => [annotation.id, annotation]));
  const splits = Object.fromEntries((partitions?.map(([name]) => name) || ["train", "validation", "test"]).map((name, index) => {
    const records = transactions.filter(tx => tags.get(tx.id).split === name);
    const fraud = folds[index].tags.filter(item => item.label === 1).length;
    return [name, { size: records.length, fraud, legitimate: records.length - fraud, from: records[0].graphRecordedAt, to: records.at(-1).graphRecordedAt }];
  }));
  const distribution = annotations.reduce((acc, annotation) => {
    acc[annotation.scenario] = (acc[annotation.scenario] || 0) + 1;
    return acc;
  }, {});
  const id = `dataset-${digest(JSON.stringify({ config, transactions, annotations, audits })).slice(0, 20)}`;
  return { metadata: { id, config, distribution, splits, size, fraud: annotations.filter(item => item.label === 1).length, source: "SYNTHETIC" }, transactions, annotations, audits, personalCustomers: [] };
}
