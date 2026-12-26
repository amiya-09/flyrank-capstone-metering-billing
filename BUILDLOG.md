# Build log

I built this project with an AI assistant. This is where it helped, where it was wrong and what I changed.

## Piece 1: design doc

- **Where AI helped:** it explained the brief, laid out the options for each decision and drafted the design doc. I made the choices and gave my reasons.
- **What I changed:** I went against its recommendation twice. I reset Pro usage on the billing date and not on the 1st of the month, because one payment should buy one allowance. And I planned all three background jobs, not only the one for webhooks.

## Piece 2: project skeleton

- **Where AI helped:** it wrote the Docker setup, the first endpoint and the tests.
- **Where it was wrong:** one test pretends to be a database that never replies. In the first version the fake database never noticed that the app had hung up, so the test could not finish. The app was right and the test was wrong. The fix was to make the fake database read, and ignore, what it is sent.
