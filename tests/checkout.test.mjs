import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const exports = {};
vm.runInNewContext(ts.transpileModule(readFileSync(new URL("../lib/checkout.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
}).outputText, { exports });
const { readRegionMatches, readAddresses, readShippingQuote, shippingOptionKey, shippingOptionLabel, etdRange, shippingHighlights, readPaymentMethods, readBankAccounts, readBankChoices, readOrder, gatewayFeeAmount, gatewayFeeRate, recommendedPaymentGroup, paymentMethodSections } = exports;

test("delivery estimates are read as day ranges", () => {
  assert.deepEqual([...etdRange("1-2 hari")], [1, 2]);
  assert.deepEqual([...etdRange("3 hari")], [3, 3]);
  assert.deepEqual([...etdRange("Hari ini")], [0, 0]);
  assert.equal(etdRange(null), null);
  assert.equal(etdRange("segera"), null);
});

test("shipping highlights mark the cheapest, the fastest, and slow services", () => {
  const option = (id, cost, etd) => ({ shipping_method_id: id, courier: "jne", courier_name: "JNE", service: `S${id}`, description: null, cost, etd });
  const tags = shippingHighlights([option(1, 15000, "5-7 hari"), option(2, 22000, "1-2 hari"), option(3, 34000, "1 hari"), option(4, 15000, "14-17 hari")]);
  assert.deepEqual({ ...tags.get("1:S1") }, { cheapest: true, fastest: false, slow: true });
  assert.deepEqual({ ...tags.get("2:S2") }, { cheapest: false, fastest: false, slow: false });
  assert.deepEqual({ ...tags.get("3:S3") }, { cheapest: false, fastest: true, slow: false });
  assert.equal(tags.get("4:S4").cheapest, true);

  // Nothing to compare: no "cheapest" when every price is the same, no "fastest" without estimates.
  const flat = shippingHighlights([option(1, 10000, null), option(2, 10000, null)]);
  assert.deepEqual({ ...flat.get("1:S1") }, { cheapest: false, fastest: false, slow: false });
});

test("region search results keep only labelled kelurahan codes", () => {
  const sarijadi = { code: "32.73.01.1001", label: "Sarijadi, Sukasari, Kota Bandung, Jawa Barat 40151" };
  assert.deepEqual(readRegionMatches({ data: [sarijadi] }), [sarijadi]);
  assert.deepEqual(readRegionMatches([
    sarijadi,
    { code: "32.73.01", label: "Sukasari" },
    { code: "32.73.01.1002", label: "" },
    { code: "32.73.01.1003" },
    null,
  ]), [sarijadi]);
  assert.throws(() => readRegionMatches({ message: "failed" }));
});

test("address lists validate saved identifiers instead of treating arbitrary responses as saved addresses", () => {
  const address = { id: 1, label: "Rumah", address_code: "11.02.01.0001", address: "Jalan Uji", recipent: "Penerima", contact: "08123456789" };
  assert.equal(readAddresses([address])[0], address);
  assert.equal(readAddresses({ data: [address] })[0], address);
  assert.throws(() => readAddresses({ message: "Unauthenticated" }));
  assert.throws(() => readAddresses([{ ...address, id: undefined }]));
});

test("shipping options keep courier, service, price, and estimate, and reject malformed rows", () => {
  const quote = readShippingQuote({ data: { weight: 1500, estimated: false, options: [
    { shipping_method_id: 2, courier: "sicepat", courier_name: "SiCepat", service: "REG", description: "Reguler", cost: 22000, etd: "1-2 hari" },
    { shipping_method_id: 1, courier: "jne", courier_name: "JNE", courier_logo: "https://sellosy.com/images/couriers/jne.webp", service: null, description: null, cost: 15000, etd: null },
    { shipping_method_id: 3, courier: "tiki", courier_name: "TIKI", courier_logo: "javascript:alert(1)", service: null, description: null, cost: 18000, etd: null },
  ] } });
  assert.equal(quote.weight, 1500);
  assert.equal(quote.estimated, false);
  assert.equal(shippingOptionLabel(quote.options[0]), "SiCepat REG");
  assert.equal(shippingOptionLabel(quote.options[1]), "JNE");
  assert.equal(shippingOptionKey(quote.options[0]), "2:REG");
  assert.equal(shippingOptionKey(quote.options[1]), "1:");
  // Logo kurir hanya URL http(s); yang lain (atau tidak ada) jadi null.
  assert.equal(quote.options[0].courier_logo, null);
  assert.equal(quote.options[1].courier_logo, "https://sellosy.com/images/couriers/jne.webp");
  assert.equal(quote.options[2].courier_logo, null);
  assert.equal(readShippingQuote({ weight: 0, estimated: true, options: [] }).estimated, true);
  assert.throws(() => readShippingQuote({ message: "The address code field is required." }));
  assert.throws(() => readShippingQuote({ weight: 1500, options: [{ shipping_method_id: 0, courier: "jne", courier_name: "JNE", cost: 1 }] }));
  assert.throws(() => readShippingQuote({ weight: 1500, options: [{ shipping_method_id: 1, courier: "jne", courier_name: "JNE", cost: "15000" }] }));
  assert.throws(() => readShippingQuote({ weight: 1500, options: [{ shipping_method_id: 1, courier: "jne", courier_name: "JNE", cost: -1 }] }));
});

test("payment methods are keyed by code, so an unnamed or code-less row is rejected", () => {
  const rows = readPaymentMethods([{ code: "bank_transfer", name: "Transfer Bank", icon: null }, { code: "qris", name: "QRIS" }]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].code, "bank_transfer");
  assert.equal(rows[0].name, "Transfer Bank");
  assert.equal(rows[1].icon, null);
  assert.equal(readPaymentMethods({ data: [{ code: "virtual_account", name: "Virtual Account" }] })[0].code, "virtual_account");
  assert.throws(() => readPaymentMethods({ message: "failed" }));
  assert.throws(() => readPaymentMethods([{ name: "Tanpa kode" }]));
  assert.throws(() => readPaymentMethods([{ code: "qris" }]));
});

test("online methods carry the payment gateway fee, charged to the buyer or the store", () => {
  const [qris, va, store, unknown] = readPaymentMethods([
    { code: "payment-singapay:qris", name: "QRIS", online: true, group: "qr", fee: { percent: 0.7, flat: 0, charged_to_customer: true } },
    { code: "payment-singapay:va", name: "Virtual Account", online: true, group: "bank_transfer", fee: { percent: 0, flat: 4000, charged_to_customer: false } },
    { code: "bank_transfer", name: "Transfer Bank", fee: { percent: 5, flat: 0, charged_to_customer: true } },
    { code: "payment-xendit:all", name: "Bayar online", online: true, group: "other", fee: null },
  ]);
  assert.deepEqual({ ...qris.fee }, { percent: 0.7, flat: 0, charged_to_customer: true });
  assert.equal(va.fee.charged_to_customer, false);
  // Metode toko tidak pernah berbiaya, apa pun isi respons.
  assert.equal(store.fee, null);
  assert.equal(unknown.fee, null);
  // Barang + ongkir Rp100.000 dengan QRIS 0,7% → biaya Rp700 (total Rp100.700); VA tarif tetap.
  assert.equal(gatewayFeeAmount(100000, qris.fee), 700);
  assert.equal(gatewayFeeAmount(100000, va.fee), 4000);
  assert.equal(gatewayFeeAmount(100000, null), 0);
  assert.equal(gatewayFeeAmount(0, qris.fee), 0);
  assert.equal(gatewayFeeRate(qris.fee), "0,7%");
  assert.equal(gatewayFeeRate({ percent: 2.9, flat: 2000, charged_to_customer: true }), "2,9% + Rp2.000");
});

test("an order reads its payment fee, zero when there is none", () => {
  const base = { id: 7, total: 90000, shipping_cost: 10000, grand_total: 100700, items: [] };
  assert.equal(readOrder({ data: { ...base, payment_fee: 700 } }).payment_fee, 700);
  assert.equal(readOrder({ data: { ...base, grand_total: 100000 } }).payment_fee, 0);
});

test("checkout bank choices keep only the bank and logo, never the account number", () => {
  const rows = readBankChoices([{ id: 2, bank: "BCA", bank_code: "bca", logo_url: "https://sellosy.com/images/banks/bca.webp", number: "12345", name: "Toko" }]);
  assert.deepEqual(Object.keys(rows[0]).sort(), ["bank", "id", "logo_url"]);
  assert.equal(rows[0].logo_url, "https://sellosy.com/images/banks/bca.webp");
  assert.equal(readBankChoices({ data: [{ id: 3, bank: "Jago" }] })[0].logo_url, null);
  assert.equal(readBankChoices([{ id: 4, bank: "BNI", logo_url: "javascript:alert(1)" }])[0].logo_url, null);
  assert.throws(() => readBankChoices({ message: "failed" }));
  assert.throws(() => readBankChoices([{ id: 2, bank: " " }]));
  assert.throws(() => readBankChoices([{ id: 0, bank: "BCA" }]));
});

test("bank accounts drop server-only columns and reject rows missing a bank, name or number", () => {
  const rows = readBankAccounts([{ id: 2, store_id: 404, bank: "BCA", name: "Demo Store", number: "12345", deleted_at: null }]);
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]).sort(), ["bank", "id", "logo_url", "name", "number"]);
  // Logo bank hanya URL http(s); yang lain (atau tidak ada) jadi null.
  assert.equal(rows[0].logo_url, null);
  assert.equal(readBankAccounts([{ id: 4, bank: "BCA", name: "Toko", number: "1", logo_url: "https://sellosy.com/images/banks/bca.webp" }])[0].logo_url, "https://sellosy.com/images/banks/bca.webp");
  assert.equal(readBankAccounts([{ id: 5, bank: "BCA", name: "Toko", number: "1", logo_url: "javascript:alert(1)" }])[0].logo_url, null);
  assert.equal(readBankAccounts({ data: [{ id: 3, bank: "BNI", name: "Toko", number: "9" }] })[0].bank, "BNI");
  assert.throws(() => readBankAccounts({ message: "failed" }));
  assert.throws(() => readBankAccounts([{ id: 2, bank: "BCA", name: "Demo Store" }]));
  assert.throws(() => readBankAccounts([{ id: 0, bank: "BCA", name: "Demo Store", number: "1" }]));
});

test("order responses expose the amount to transfer and tolerate a payment without a bank account", () => {
  const order = readOrder({ data: {
    id: 2, status: "pending", total: 873000, shipping_cost: 9000, discount: 0,
    unique_payment_code: 976, grand_total: 882976,
    payment: { method: "bank_transfer", bank_account: { id: 2, bank: "BCA", name: "Demo Store", number: "12345" } },
    shipping: { status: "assigned", service: "REG", method: { id: 1, name: "JNE" } },
  } });
  assert.equal(order.grand_total, 882976);
  assert.equal(order.unique_payment_code, 976);
  assert.equal(order.bank_account.number, "12345");
  assert.equal(order.shipping_method, "JNE REG");

  const qris = readOrder({ id: 3, status: "pending", total: 1000, shipping_cost: 0, grand_total: 1000, unique_payment_code: null, payment: { method: "qris", bank_account: null }, shipping: null });
  assert.equal(qris.unique_payment_code, null);
  assert.equal(qris.bank_account, null);
  assert.equal(qris.shipping_method, null);
  assert.equal(qris.qris_code, null);

  // QRIS dinamis dari backend: dipakai apa adanya untuk digambar; selain isi QRIS diabaikan (pakai gambar statis).
  const code = "00020101021226120008ID.TOKO5204594253033605404100058 02ID5905TOKO A6304ABCD".replace(" ", "");
  assert.equal(readOrder({ id: 4, status: "pending", total: 1000, shipping_cost: 0, grand_total: 1000, qris_code: code, payment: null, shipping: null }).qris_code, code);
  for (const value of ["https://example.test", "000201\nX", 42, "000201".padEnd(600, "1")]) {
    assert.equal(readOrder({ id: 4, status: "pending", total: 1000, shipping_cost: 0, grand_total: 1000, qris_code: value, payment: null, shipping: null }).qris_code, null);
  }

  assert.throws(() => readOrder({ message: "Keranjang kosong, tidak ada yang bisa di-checkout." }));
  assert.throws(() => readOrder({ id: 2, total: 1000, shipping_cost: 0 }));
});

test("order lines carry photos and pre-order data, skipping malformed rows", () => {
  const order = readOrder({ data: {
    id: 4, status: "pending", total: 20000, shipping_cost: 0, grand_total: 20000, preorder_ready_at: "2026-10-11",
    items: [
      { id: 81, amount: 2, price: 10000, preorder_duration: 14, product: { name: "Tas", slug: "tas-kanvas", images: [{ public_url: "http://img/a.webp" }] }, variant: { label: "Merah" }, review: { rating: 5, feedback: "Rapi" } },
      { amount: 1, price: 5000, product: { name: "Topi", images: [] }, variant: null },
      { amount: 1, price: 5000, product: null },
    ],
  } });
  assert.equal(order.preorder_ready_at, "2026-10-11");
  assert.equal(order.reviewable, false);
  assert.deepEqual(JSON.parse(JSON.stringify(order.items)), [
    { id: 81, name: "Tas", variant: "Merah", amount: 2, price: 10000, preorder_duration: 14, image: "http://img/a.webp", review: { rating: 5, comment: "Rapi", media: [] }, slug: "tas-kanvas" },
    { id: null, name: "Topi", variant: null, amount: 1, price: 5000, preorder_duration: 0, image: null, review: null, slug: null },
  ]);
  assert.equal(readOrder({ id: 6, status: "delivered", total: 1, shipping_cost: 0, grand_total: 1, reviewable: true }).reviewable, true);
  const plain = readOrder({ id: 5, status: "pending", total: 1, shipping_cost: 0, grand_total: 1 });
  assert.deepEqual(JSON.parse(JSON.stringify(plain.items)), []);
  assert.equal(plain.preorder_ready_at, null);
});

test("QRIS is recommended up to a Rp3.000 fee, virtual account above it", () => {
  const charged = (percent, flat) => ({ percent, flat, charged_to_customer: true });
  const methods = [
    { code: "bank_transfer", name: "Transfer bank", icon: null, online: false, group: null, provider: null, fee: null },
    { code: "payment-singapay:va_bca", name: "Virtual Account BCA", icon: null, online: true, group: "bank_transfer", provider: "SingaPay", fee: charged(0, 4000) },
    { code: "payment-singapay:qris", name: "QRIS", icon: null, online: true, group: "qr", provider: "SingaPay", fee: charged(0.7, 0) },
  ];
  // 0,7% × Rp428.571 = Rp3.000 (dibulatkan): batasnya masih QRIS.
  assert.equal(recommendedPaymentGroup(methods, 428_571), "qr");
  assert.equal(recommendedPaymentGroup(methods, 500_000), "bank_transfer");
  assert.equal(recommendedPaymentGroup(methods, null), null);
  // Biaya ditanggung toko, atau salah satu kelompok tidak ada: tidak ada yang dibandingkan.
  assert.equal(recommendedPaymentGroup(methods.map((method) => method.fee ? { ...method, fee: { ...method.fee, charged_to_customer: false } } : method), 500_000), null);
  assert.equal(recommendedPaymentGroup(methods.filter((method) => method.group !== "bank_transfer"), 500_000), null);

  const flagged = (base) => [...paymentMethodSections(methods, base).filter((section) => section.recommended).map((section) => section.key)];
  assert.deepEqual(flagged(500_000), ["online-bank_transfer"]);
  assert.deepEqual(flagged(100_000), ["online-qr"]);
  assert.deepEqual(flagged(null), []);
});
