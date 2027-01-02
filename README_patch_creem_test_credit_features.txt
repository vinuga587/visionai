BOSONBAY — CORRECTED CREEM TEST CREDIT FEATURE PATCH

WHAT THE PREVIOUS RUN FOUND
CREEM returned:
"Credits that require moderation always go to the customer's AI generation wallet. Omit bucket_name when requires_moderation is true."

The previous patch included both:
  bucket_name: "generation"
  requires_moderation: true
That combination is invalid. This corrected version omits bucket_name. CREEM automatically routes moderated AI generation credits into the generation wallet.

WHAT THIS SCRIPT DOES
- Requires a CREEM Test API key (creem_test_...).
- Uses only https://test-api.creem.io.
- Reads and validates all four test products, their IDs, USD currency, recurring billing, and prices.
- Default mode is read-only.
- With --apply, it configures Pro (1000), Pro Max (3000), and Ultra (7000) with:
    type: customerCredits
    amount: the plan credit amount
    unit_label: credits
    requires_moderation: true
    resets_each_period: true
- It deliberately omits bucket_name because CREEM automatically routes moderated credits to the AI generation wallet.
- It verifies each changed product with a fresh GET request.
- Custom is not modified pending confirmation of quantity-scaled credit grants.
- It does not print or send your API key to the terminal.

HOW TO RUN
1. Replace your old patch_creem_test_credit_features.mjs with this corrected one.
2. Keep it in the project root beside .env.
3. Run read-only first:
   node patch_creem_test_credit_features.mjs
4. Check that the product IDs/prices are the expected TEST products.
5. Apply:
   node patch_creem_test_credit_features.mjs --apply

IMPORTANT
- Do not run this with a live key. It refuses keys not beginning with creem_test_.
- This updates Test Mode products only.
- It does not retroactively grant credits for previous successful purchases.
- Do not manually grant or re-purchase historical payments until reconciled.
- Keep your .env private and out of Git.
