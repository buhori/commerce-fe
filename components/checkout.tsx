"use client";

import { Spinner } from "./spinner";
import { Icon } from "./icons";
import { Button, ButtonLink } from "@/components/ui/button";
import { useId, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { cartItemsOptions, preorderItemsOptions } from "@/lib/cart-queries";
import { useRouter } from "next/navigation";
import { getCartUnitPrice, getCartVariantId } from "@/lib/cart";
import { StoreEventOnMount } from "./plugin-scripts";
import { checkoutErrorMessage, couponDiscountFor, couponErrorMessage, fieldError, gatewayFeeAmount, gatewayFeeRate, isManualPayment, jsonHeaders, readCoupon, readOrderId, shippingOptionLabel, type AddressDetails, type AppliedCoupon, type BankChoice, type PaymentMethod, type ShippingOption } from "@/lib/checkout";
import { addDays, formatDate, formatPrice } from "@/lib/format";
import { preorderDays } from "@/lib/store-shared";
import { ProductImage } from "./product-image";
import { AddressForm } from "./address-form";
import { DeliveryOptions } from "./delivery-options";
import { SavedAddresses } from "./saved-addresses";
import { AddressSummary } from "./address-summary";
import { useCart } from "./cart-provider";

const steps = [
  { title: "Alamat & kontak", hint: "Tujuan pengiriman" },
  { title: "Pengiriman & pembayaran", hint: "Kurir dan cara bayar" },
] as const;

// Produk digital semua: tidak ada alamat atau kurir, hanya data pembeli dan cara bayar.
const digitalSteps = [
  { title: "Data pembeli", hint: "Nama, WhatsApp, email" },
  { title: "Pembayaran", hint: "Cara bayar" },
] as const;

// coupons: paket toko menyertakan kode kupon (store.features berisi "coupon").
export function Checkout({ currency, preorder = false, coupons = false }: { currency: string; preorder?: boolean; coupons?: boolean }) {
  // A pre-order checkout reads its own one-product cart, never the shopping cart.
  const cart = useQuery(preorder ? preorderItemsOptions : cartItemsOptions);
  const items = cart.data ?? [];
  // Potongan kupon dihitung backend untuk isi keranjang tertentu; bila isinya berubah, kupon diperiksa ulang.
  const cartKey = items.map((item) => `${item.id}:${item.product_variant_id ?? ""}:${item.amount}:${getCartUnitPrice(item) ?? ""}`).join("|");
  const [step, setStep] = useState(0);
  const [mode, setMode] = useState<"new" | "saved">("new");
  const [selected, setSelected] = useState<AddressDetails | null>(null);
  const [shipping, setShipping] = useState<ShippingOption | null>(null);
  const [payment, setPayment] = useState<PaymentMethod | null>(null);
  const [optionsVersion, setOptionsVersion] = useState(0);
  const [bankAccount, setBankAccount] = useState<BankChoice | null>(null);
  const [placing, setPlacing] = useState(false);
  const [placeError, setPlaceError] = useState<string | null>(null);
  const [couponCode, setCouponCode] = useState("");
  const [coupon, setCoupon] = useState<{ applied: AppliedCoupon; cartKey: string } | null>(null);
  const [couponError, setCouponError] = useState<string | null>(null);
  const [applyingCoupon, setApplyingCoupon] = useState(false);
  const couponLock = useRef(false);
  const couponId = useId();
  const { refresh } = useCart();
  const router = useRouter();
  const placeLock = useRef(false);
  // A shipping rate belongs to one address; changing it drops the chosen rate.
  const chooseAddress = (address: AddressDetails) => { setSelected(address); setShipping(null); };
  const needsBankAccount = payment?.code === "bank_transfer";
  // Isinya produk digital semua: tanpa kurir dan ongkir, link download dikirim ke email setelah lunas.
  const digitalOnly = items.length > 0 && items.every((item) => item.product?.is_digital_product === true);
  const shippingCost = digitalOnly ? 0 : shipping?.cost ?? null;
  const couponStale = Boolean(coupon && coupon.cartKey !== cartKey);
  // Kupon yang belum diperiksa ulang tidak dihitung, supaya total di layar sama dengan tagihan backend.
  const activeCoupon = coupon && !couponStale ? coupon.applied : null;
  // Data pembeli tanpa alamat hanya cukup untuk produk digital; bila isi keranjang berubah, alamat diminta lagi.
  const buyer = selected?.id && (digitalOnly || selected.address_code) ? selected : null;
  const ready = Boolean(buyer && (digitalOnly || shipping) && payment && (!needsBankAccount || bankAccount)) && !couponStale && !applyingCoupon;

  async function applyCoupon(code: string) {
    const trimmed = code.trim();
    if (couponLock.current || !trimmed) return;
    couponLock.current = true;
    setApplyingCoupon(true);
    setCouponError(null);
    // Isi keranjang saat diperiksa; hasilnya hanya berlaku untuk isi yang sama.
    const checkedFor = cartKey;
    try {
      const response = await fetch("/api/checkout/coupon", {
        method: "POST", credentials: "same-origin", headers: jsonHeaders(),
        body: JSON.stringify({ code: trimmed, ...(preorder ? { cart: "preorder" } : {}) }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        setCoupon(null);
        setCouponError(couponErrorMessage(response.status, data));
        return;
      }
      setCoupon({ applied: readCoupon(data), cartKey: checkedFor });
      setCouponCode("");
    } catch {
      setCouponError(couponErrorMessage(500, null));
    } finally {
      couponLock.current = false;
      setApplyingCoupon(false);
    }
  }

  function removeCoupon() {
    setCoupon(null);
    setCouponError(null);
  }

  async function placeOrder() {
    if (placeLock.current || !ready) return;
    placeLock.current = true;
    setPlacing(true);
    setPlaceError(null);
    try {
      const response = await fetch("/api/checkout", {
        method: "POST", credentials: "same-origin", headers: jsonHeaders(),
        body: JSON.stringify({
          address_id: buyer!.id,
          ...(digitalOnly ? {} : { shipping_method_id: shipping!.shipping_method_id, shipping_service: shipping!.service }),
          payment_method: payment!.code,
          ...(needsBankAccount ? { bank_account_id: bankAccount!.id } : {}),
          ...(activeCoupon ? { coupon_code: activeCoupon.code } : {}),
          ...(preorder ? { cart: "preorder" } : {}),
        }),
      });
      const data = await response.json().catch(() => null);
      // The store requires an account and the session ended mid-checkout.
      if (response.status === 401 && data?.login_required) {
        router.push(`/login?next=${encodeURIComponent(preorder ? "/checkout?type=preorder" : "/checkout")}`);
        return;
      }
      // Rates moved since they were shown: reload them so the buyer picks again.
      if (response.status === 422 && data?.errors?.shipping_service) {
        setShipping(null);
        setOptionsVersion((value) => value + 1);
      }
      // Kupon ditolak saat pesanan dibuat (mis. kuota habis): lepas kuponnya, pembeli memutuskan lagi.
      const rejectedCoupon = response.status === 422 ? fieldError(data, "coupon_code") : null;
      if (rejectedCoupon) {
        setCoupon(null);
        setCouponError(rejectedCoupon);
        throw new Error(rejectedCoupon);
      }
      if (!response.ok) {
        throw new Error(checkoutErrorMessage(response.status, data));
      }
      const id = readOrderId(data);
      // The backend closes the cart; invalidate count and shared cart items.
      void refresh();
      // replace(): the cart behind this page is gone, so going back is a dead end.
      router.replace(`/payment/${id}`);
    } catch (error) {
      setPlaceError(error instanceof Error ? error.message : "Pesanan belum dapat dibuat.");
    } finally {
      placeLock.current = false;
      setPlacing(false);
    }
  }

  if (cart.isPending) return <div className="empty-state" aria-busy="true"><Spinner size={28} label="Memuat ringkasan belanja…" /></div>;
  if (cart.isError) return <div className="empty-state" role="alert"><p>Keranjang belum dapat dimuat.</p><Button variant="secondary" disabled={cart.isFetching} onClick={() => void cart.refetch()}>{cart.isFetching ? "Memuat…" : "Coba lagi"}</Button></div>;
  if (!items.length) return <div className="empty-state"><h2>{preorder ? "Tidak ada pesanan pre-order" : "Keranjang kosong"}</h2><ButtonLink href="/">Lihat produk</ButtonLink></div>;
  const prices = items.map((item) => getCartUnitPrice(item));
  const totalKnown = prices.every((price) => price !== null);
  const total = items.reduce((sum, item, index) => sum + (prices[index] ?? 0) * item.amount, 0);
  // Kupon barang tidak memotong melebihi subtotal; kupon ongkir tidak melebihi ongkir (null sampai kurir dipilih).
  const couponDiscountKnown = activeCoupon ? couponDiscountFor(activeCoupon, total, shippingCost) : 0;
  const couponDiscount = couponDiscountKnown ?? 0;
  const shippingCoupon = activeCoupon?.applies_to === "shipping";
  // Biaya admin payment gateway yang dibebankan ke pembeli (metode online); dihitung ulang dan disimpan di server.
  const paymentFee = shippingCost !== null && payment?.fee?.charged_to_customer ? gatewayFeeAmount(total - couponDiscount + shippingCost, payment.fee) : 0;
  const longestPreorder = Math.max(0, ...items.map((item) => preorderDays(item.product)));

  return (
    <div className="checkout-layout">
      {/* Untuk plugin analytics (mis. Meta Pixel InitiateCheckout); sekali per isi keranjang. */}
      <StoreEventOnMount name="store:checkout_started" detail={{
        cart_id: null,
        total,
        currency,
        items: items.map((item, index) => ({
          product_id: item.product?.id ?? item.product_id,
          variant_id: getCartVariantId(item) ?? null,
          name: item.product?.name ?? null,
          qty: item.amount,
          price: prices[index] ?? 0,
        })),
      }} />
      <section className="checkout-addresses" aria-labelledby="checkout-step-title">
        <ol className="checkout-steps">
          {(digitalOnly ? digitalSteps : steps).map((entry, index) => (
            <li key={entry.title} aria-current={index === step ? "step" : undefined} data-complete={index < step}>
              {/* Step two stays locked until an address is ready to ship to. */}
              <button type="button" onClick={() => setStep(index)} disabled={index > 0 && !buyer}>
                <span className="checkout-step-index" aria-hidden="true">{index < step ? <Icon name="check" /> : index + 1}</span>
                <span className="checkout-step-label"><strong>{entry.title}</strong><span>{entry.hint}</span></span>
              </button>
            </li>
          ))}
        </ol>
        <div className="commerce-form-heading">
          <span className="commerce-section-icon"><Icon name={step === 0 ? "pin" : "truck"} /></span>
          <div><p>LANGKAH {step + 1} DARI 2</p><h2 id="checkout-step-title">{step === 0 ? (digitalOnly ? "Data pembeli" : "Ke mana pesanan dikirim?") : digitalOnly ? "Pembayaran" : "Pengiriman & pembayaran"}</h2></div>
        </div>

        {/* Produk digital: hanya data pembeli, tanpa pilihan alamat tersimpan. */}
        {digitalOnly && (
          <div hidden={step !== 0}>
            <AddressForm contactOnly submitLabel="Lanjut ke pembayaran" onSaved={(contact) => { chooseAddress(contact); setStep(1); }} />
          </div>
        )}
        {/* Keep the guest form mounted so switching modes or steps does not lose a draft. */}
        <div hidden={step !== 0 || digitalOnly}>
          <div className="checkout-modes" role="group" aria-label="Sumber alamat">
            <button type="button" aria-pressed={mode === "new"} onClick={() => setMode("new")}>Tambah alamat</button>
            <button type="button" aria-pressed={mode === "saved"} onClick={() => setMode("saved")}>Alamat tersimpan</button>
          </div>
          {/* Saving the address is the step-one action itself, so it doubles as the step forward. */}
          <div hidden={mode !== "new"}>
            <AddressForm submitLabel="Lanjut ke pengiriman" onSaved={(address) => { chooseAddress(address); setStep(1); }} />
          </div>
          {mode === "saved" && <SavedAddresses selectedId={selected?.id} onSelect={chooseAddress} onAdd={() => setMode("new")}
            onDeleted={(id) => { if (selected?.id === id) { setSelected(null); setShipping(null); } }} />}
        </div>
        {step === 1 && buyer && (
          <DeliveryOptions shipping={shipping} payment={payment} bankAccount={bankAccount}
            addressCode={buyer.address_code ?? ""} currency={currency} preorder={preorder} refreshKey={optionsVersion} digital={digitalOnly}
            feeBase={shippingCost !== null && totalKnown ? total - couponDiscount + shippingCost : null}
            onShippingChange={setShipping}
            onPaymentChange={(method) => { setPayment(method); if (method.code !== "bank_transfer") setBankAccount(null); }}
            onBankAccountChange={setBankAccount} />
        )}

        {step === 0 && mode === "saved" && !digitalOnly && (
          <div className="checkout-actions">
            <Button type="button" disabled={!buyer} onClick={() => setStep(1)}>Lanjut ke pengiriman</Button>
            {!buyer && <p className="field-hint" role="status">Pilih alamat dulu untuk melanjutkan.</p>}
          </div>
        )}
        {step === 1 && (
          <div className="checkout-actions checkout-actions-row">
            <Button type="button" disabled={!ready || placing} onClick={placeOrder}>
              {placing ? "Membuat pesanan…" : "Buat pesanan"}<Icon name="arrow" />
            </Button>
            <Button type="button" variant="secondary" disabled={placing} onClick={() => setStep(0)}>{digitalOnly ? "Kembali ke data pembeli" : "Kembali ke alamat"}</Button>
            {!ready && !placing && (
              <p className="field-hint" role="status">
                {!buyer ? (digitalOnly ? "Isi data pembeli dulu." : "Alamat ini belum tersimpan di server, simpan ulang alamatnya dulu.")
                  : !shipping && !digitalOnly ? "Pilih layanan pengiriman dulu."
                  : !payment ? "Pilih metode pembayaran dulu."
                  : needsBankAccount && !bankAccount ? "Pilih rekening tujuan transfer dulu."
                  : applyingCoupon ? "Kupon sedang diperiksa…"
                  : "Isi keranjang berubah. Periksa ulang kupon atau hapus kuponnya dulu."}
              </p>
            )}
            {placeError && <p className="cart-feedback cart-feedback-error" role="alert">{placeError}</p>}
          </div>
        )}
      </section>
      <aside className="commerce-sidebar" aria-label="Ringkasan pesanan">
      <section className="cart-summary checkout-summary">
        <div className="commerce-summary-heading"><h2>Ringkasan pesanan</h2><span className="commerce-count">{items.reduce((sum, item) => sum + item.amount, 0)} barang</span></div>
        <ul className="checkout-products">
          {items.map((item, index) => (
            <li key={item.id}>
              <span className="checkout-product-art" aria-hidden="true">
                <ProductImage key={item.product?.image} src={item.product?.image} name="" />
              </span>
              <div>
                <strong>{item.product?.name || `Produk #${item.product_id}`}</strong>
                {item.variant?.label && <span>{item.variant.label}</span>}
                <span>{item.amount} barang{preorderDays(item.product) > 0 && <> · <span className="preorder-tag">Pre-order</span></>}</span>
              </div>
              <strong>{prices[index] !== null ? formatPrice(prices[index]! * item.amount, currency) : "—"}</strong>
            </li>
          ))}
        </ul>
        {longestPreorder > 0 && (
          <p className="preorder-summary">
            Pre-order ini siap dikirim paling cepat{" "}
            <strong>{formatDate(addDays(longestPreorder))}</strong>.
          </p>
        )}
        {coupons && (
          <section className="checkout-coupon" aria-label="Kupon">
            {coupon ? (
              <>
                <div className="checkout-coupon-applied">
                  <span><Icon name="check" /><strong>{coupon.applied.code}</strong>{coupon.applied.label && <span className="price-badge">{coupon.applied.label}</span>}</span>
                  <Button variant="text" size="sm" disabled={placing || applyingCoupon} onClick={removeCoupon} aria-label={`Hapus kupon ${coupon.applied.code}`}>Hapus</Button>
                </div>
                {couponStale && (
                  <p className="field-hint" role="status">
                    Isi keranjang berubah, jadi potongan kupon perlu dihitung ulang.{" "}
                    <Button variant="text" size="sm" disabled={placing || applyingCoupon} onClick={() => void applyCoupon(coupon.applied.code)}>
                      {applyingCoupon ? "Memeriksa…" : "Periksa ulang"}
                    </Button>
                  </p>
                )}
              </>
            ) : (
              <form className="checkout-field" onSubmit={(event) => { event.preventDefault(); void applyCoupon(couponCode); }}>
                <label htmlFor={`${couponId}-code`}>Kode kupon</label>
                <div className="checkout-coupon-row">
                  <input id={`${couponId}-code`} value={couponCode} maxLength={50} autoComplete="off" autoCapitalize="characters" spellCheck={false}
                    disabled={applyingCoupon || placing} aria-invalid={Boolean(couponError)} aria-describedby={couponError ? `${couponId}-error` : undefined}
                    onChange={(event) => { setCouponCode(event.target.value); setCouponError(null); }} />
                  <Button type="submit" variant="secondary" disabled={!couponCode.trim() || applyingCoupon || placing}>{applyingCoupon ? "Memeriksa…" : "Pakai"}</Button>
                </div>
              </form>
            )}
            {couponError && <p id={`${couponId}-error`} className="field-error" role="alert">{couponError}</p>}
          </section>
        )}
        <div className="cart-subtotal"><span>Subtotal</span><strong>{totalKnown ? formatPrice(total, currency) : "Belum tersedia"}</strong></div>
        {activeCoupon && totalKnown && (
          <div className="checkout-coupon-discount"><span>{shippingCoupon ? "Diskon ongkir" : "Kupon"} {activeCoupon.code}</span><strong>{couponDiscountKnown === null ? "Setelah kurir dipilih" : `−${formatPrice(couponDiscount, currency)}`}</strong></div>
        )}
        {digitalOnly
          ? <div><span>Ongkos kirim</span><strong>Tidak ada (produk digital)</strong></div>
          : <div><span>Ongkos kirim{shipping ? ` (${shippingOptionLabel(shipping)})` : ""}</span><strong>{shipping ? formatPrice(shipping.cost, currency) : "Belum dipilih"}</strong></div>}
        {shippingCost !== null && totalKnown && paymentFee > 0 && payment?.fee && (
          <div className="checkout-payment-fee"><span>Biaya layanan pembayaran ({payment.name} {gatewayFeeRate(payment.fee)})</span><strong>{formatPrice(paymentFee, currency)}</strong></div>
        )}
        {shippingCost !== null && totalKnown
          ? <div className="cart-total"><span>Total belanja</span><strong>{formatPrice(total - couponDiscount + shippingCost + paymentFee, currency)}</strong></div>
          : <p>Belum termasuk ongkos kirim.</p>}
        {buyer && (
          <section className="checkout-selected" aria-label={digitalOnly ? "Data pembeli" : "Alamat dipilih"}>
            <h3>{digitalOnly ? "Data pembeli" : "Dikirim ke"}</h3>
            <AddressSummary address={buyer} />
          </section>
        )}
        {(shipping || payment) && (
          <section className="checkout-selected" aria-label="Pengiriman dan pembayaran">
            <h3>{digitalOnly ? "Pembayaran" : "Pengiriman & pembayaran"}</h3>
            <dl className="checkout-choices">
              {digitalOnly
                ? <div><dt>Pengiriman</dt><dd>Link download lewat email</dd></div>
                : <div><dt>Kurir</dt><dd>{shipping ? shippingOptionLabel(shipping) : "Belum dipilih"}</dd></div>}
              {shipping?.etd && <div><dt>Estimasi</dt><dd>{shipping.etd}</dd></div>}
              <div><dt>Pembayaran</dt><dd>{payment?.name || "Belum dipilih"}</dd></div>
            </dl>
          </section>
        )}
      </section>
      <p className="commerce-note"><Icon name="info" />{isManualPayment(payment?.code) ? "Nominal akhir beserta kode unik akan ditampilkan setelah pesanan dibuat."
        : payment?.online ? `Instruksi ${payment.name} ditampilkan setelah pesanan dibuat. Pembayaran dikonfirmasi otomatis.`
        : "Periksa kembali rincian pesanan sebelum melanjutkan ke pembayaran."}</p>
      <ButtonLink variant="secondary" href={preorder ? "/" : "/cart"} className="commerce-continue">{preorder ? "Lanjut belanja" : "Edit keranjang"}<Icon name="arrow" /></ButtonLink>
      </aside>
    </div>
  );
}
