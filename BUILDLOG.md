# Build log

I built this project with an AI assistant. This is where it helped, where it was wrong and what I changed.

## Piece 1: design doc

- **Where AI helped:** it explained the brief, laid out the options for each decision and drafted the design doc. I made the choices and gave my reasons.
- **What I changed:** I went against its recommendation twice. I reset Pro usage on the billing date and not on the 1st of the month, because one payment should buy one allowance. And I planned all three background jobs, not only the one for webhooks.

## Piece 2: project skeleton

- **Where AI helped:** it wrote the Docker setup, the first endpoint and the tests.
- **Where it was wrong:** one test pretends to be a database that never replies. In the first version the fake database never noticed that the app had hung up, so the test could not finish. The app was right and the test was wrong. The fix was to make the fake database read, and ignore, what it is sent.

## Piece 3: tables, demo data and API keys

- **Where AI helped:** it wrote the tables, the API key check, the demo data and the tests. It also broke eight parts on purpose, such as the rule for one open period, to check that a test fails each time.
- **What the old code got wrong:** when the database was down, only `/health` answered `503`. Any other address would have answered `500`, although my design says `503`. The key check asks the database on every request, so this piece fixes it.
- **What changed for older tests:** every address now needs a key, so the tests for `400`, `404`, `413` and `415` had to start sending one.

## Piece 4: recording usage

- **Where AI helped:** it wrote the tests first, then the code. After that it broke ten parts on purpose, such as the lock and the month end, to check that a test fails each time.
- **Where it was wrong:** two of those breaks went unnoticed at first. The test for a refused request passed even when the transaction was left open, because it looked from the same connection it was checking. It now looks from a second one.
- **What the old code got wrong:** any error inside a transaction closed the database connection. That was fine for the seed command, but here every `409` would have cost a new connection. Now the app undoes the transaction and keeps the connection.

## Piece 5: usage limits

- **Where AI helped:** it wrote the tests first, then the limit check and the two errors. After that it broke 14 parts on purpose, such as the lock and the order of the checks, to see that a test fails each time.
- **Where it was wrong:** the test for many calls at once passed even without the lock. It sent 50 calls with 10 left, and the app has exactly 10 database connections. So without the lock 10 calls got through at once, which was the right number by luck. Now only 3 are left, and without the lock the test fails.
- **What changed for older tests:** two tests from piece 4 used more tokens than Free allows, so they had to change once the limit was there.

## Piece 6: pricing

- **Where AI helped:** it explained the pricing, wrote the tests first and then the code. After that it broke 13 parts on purpose, such as the price of reasoning tokens and the rounding, to see that a test fails each time.
- **What I changed:** it recommended one price list for all usage, old and new. I chose to save the prices with every event, so that old usage keeps its cost and I can always show how it was worked out.
- **Where it was wrong:** one of the 13 breaks went unnoticed. Rounding everything up passed all the tests, because today's prices only ever leave exactly half a micro-dollar, and a half goes up anyway. There is now a test with a price that leaves less than half.
- **What changed for older tests:** the ones that save events directly now have to send prices, because the database refuses an event without them.

## Piece 7: monthly usage and cost

- **Where AI helped:** it noticed that my design would hide a month's cost at the moment it becomes final, and suggested a list of earlier periods. I agreed, because a customer needs that figure most after the month is over. It wrote the tests first, then the code, and broke 16 parts on purpose to see that a test fails each time.
- **Where it was wrong:** two of the 16 breaks went unnoticed. In the test for many checks at once, the first check was done before the others had even connected to the database, so a missing lock made no difference. Now the test opens all the connections first. The other break was a second guard that keeps customers apart, which had no test of its own.
- **What changed in older code:** the cost calculation took one set of prices. It now takes several, because one month can have requests at different prices.

## Piece 8: Stripe Checkout

- **Where AI helped:** it pointed out that a customer could pay twice, because my database still says Free until the webhook arrives. I chose to ask Stripe first, because asking twice must not charge twice. It wrote the tests first, then the code, tried it against Stripe's real test mode, and broke 20 parts on purpose to see that a test fails each time.
- **Where it was wrong:** it used a setting for card payments that this version of Stripe's library no longer has. All the tests passed, because my stand-in for Stripe accepts anything. The type check caught it. A stand-in only proves what I send, not that Stripe accepts it, so I also ran it against the real test mode.
- **What the first version missed:** when a page was still open, it returned that page without asking about a subscription. A subscription made by hand in Stripe would have gone unnoticed. Now it always asks. Two of the 20 breaks also went unnoticed at first. One needed a test, and the other showed that a setting did nothing useful, so I removed it.
- **What changed in older code:** looking up a plan is now shared between usage and checkout.

## Piece 9: Stripe webhook and the background job

- **Where AI helped:** it pointed out that Stripe doesn't send a message again once I have answered `200`, so I have to do the retries myself. I chose to raise an alert after 5 failed tries and to keep trying for 3 days, because someone who has paid shouldn't depend on me noticing a log line. It wrote the tests first, then the code, and ran it against Stripe's test mode, with an outage, a cancellation and a declined card.
- **What the design got wrong:** I had planned to fetch only the subscription that the message is about. Then a late message about an old subscription needs a special rule. Asking Stripe what the customer has now needs no such rule, so I changed the design and the table.
- **Where it was wrong:** it broke 35 parts on purpose, and six of those breaks went unnoticed at first. Five needed a better test, such as a database that goes away in the middle of the work. The sixth showed that a check did nothing, so it is gone. The first new test for the customer lock still passed without the lock, and had to be made stricter.
- **What changed in older code:** opening and closing a usage period is now shared between the billable requests and the worker. Opening a period that already exists brings back its usage and never starts it at 0.

## Piece 11: usage alerts

I built this one before piece 10, because I wanted the stretch goals done before the final checks.

- **Where AI helped:** it laid out three ways to reach a customer. I chose a real email to a test inbox, because a list that the customer has to open notifies nobody. It wrote the tests first, then the code, and broke 35 parts on purpose to see that a test fails each time.
- **Where it was wrong:** it set two timeouts for the mail server where one was enough. Taking the second one out changed nothing, so it is gone. One break is still not noticed by a test: the timeout for a mail server that can't be reached at all. I saw that one work in Docker, when the mail server was stopped.
- **What the old code got wrong:** when the database connection dropped while the worker was waiting for Stripe, the whole app stopped. The test from piece 9 for this case passed, but the error showed up beside it in some runs. The email worker waits in the same way, so I fixed it for both and gave it a test of its own.
- **What changed in older code:** the rules for trying again are now shared by both workers. Every customer now has an email address.

## Piece 12: the nightly check with Stripe

- **Where AI helped:** it laid out three things the job could do with a difference: fix it, only report it, or fetch the messages that Stripe couldn't deliver. I agreed with its recommendation to fix the plan and log an alert. It wrote the tests first, then the code, broke 39 parts on purpose to see that a test fails each time, and ran it against Stripe's test mode with a missed payment, a missed cancellation and an outage.
- **What the design got wrong:** my rule said that a plan changes only after a verified webhook. That can't be true if a lost webhook should be repaired. The rule now says that Stripe itself has to confirm the change.
- **Where it was wrong:** one of the 39 breaks went unnoticed at first, when a subscription has a new start date and the same end date. It needed a test of its own.
- **What changed in older code:** copying the plan from Stripe now says what it changed, and writes nothing if everything was the same. The worker for Stripe's messages also does the nightly check, and it now runs without a webhook secret too.

## Piece 10: final checks, README and demo

- **Where AI helped:** it laid out three ways to get a customer to the limit in the demo. I agreed with its recommendation to add one who starts at 998 of 1,000 calls, because then you can see call 1,000 allowed and call 1,001 refused. It wrote the tests first, then the code, broke five parts on purpose to see that a test fails each time, and ran the brief's five checks on a fresh copy of the repo.
- **Where it was wrong:** the first version recorded the 998 calls in 998 separate transactions. It was correct, but each test that used it took over 2 seconds. Now it is one transaction.
- **What my own run showed:** I followed the demo steps on my Mac, and the payment went through the real page and the Stripe CLI. The steps said to leave the first terminal visible, but one of its lines shows the webhook secret. Now they say to clear it first.
- **What the old docs got wrong:** the README showed the limit with one huge request, and it never said how to get the code.
