import Link from "next/link";
import ClearCompletedCheckout from "./clear-completed-checkout";

export default function CheckoutSuccess() {
  return <main className="checkout-result">
    <ClearCompletedCheckout />
    <h1>Thank you for your order</h1>
    <p>We&apos;re processing your order. Your tickets will be sent to the email address you used at checkout.</p>
    <Link href="/" className="checkout-result-button"><span aria-hidden="true">←</span> Return to events</Link>
  </main>;
}
