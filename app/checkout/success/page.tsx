import Link from "next/link";
import ClearCompletedCheckout from "./clear-completed-checkout";

export default function CheckoutSuccess() {
  return <main className="checkout-result">
    <ClearCompletedCheckout />
    <h1>Thank you</h1>
    <p>If your payment was completed, your order is being processed. Ticket delivery or a refund may take some time.</p>
    <Link href="/">Return to events</Link>
  </main>;
}
