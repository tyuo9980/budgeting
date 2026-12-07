// Copy to my-relabels.js (not in git) to fix transactions Plaid labels wrong.
// Each fix matches text in the description, and optionally an exact amount. The first match wins.
window.MY_RELABELS = [
  // A one-off share sale from an old brokerage: money moving out of investments, not income.
  { text: "BROKERAGE ACH CREDIT", amount: -1234.56, category: "Transfer in", subcategory: "Investment and retirement funds" },
  // Regular dividend deposits that Plaid calls transfers.
  { text: "BROKERAGE ACH CREDIT", category: "Income", subcategory: "Dividends" },
];
