# Your QR ordering app, in plain words

## How it works

1. Each table has its own QR code. The code is just a web link with the table number inside it.
2. A customer scans it, sees the menu, picks dishes and taps "Send to kitchen".
3. The app saves the order and the kitchen screen shows it within about 3 seconds, with the table number in large letters and a beep.
4. The kitchen taps "Start cooking", then "Ready to serve". The customer's phone shows the same progress.

Customers do not install anything or sign in. They pay at the restaurant, because this version takes no payments.

## Try it on your Mac

1. Install Node.js, the free program that runs the app: go to https://nodejs.org, download the version marked LTS and open it.
2. Unzip the app folder.
3. Open the Terminal app. Type `cd ` (with a space after it), drag the app folder into the window, and press Return.
4. In `settings.json`, fill in a `kitchenPassword` and a `qrSecret` (any long random text). They are blank here so that passwords are never stored on GitHub. Then type `node server.js` and press Return. If your Mac asks about incoming connections, choose Allow.
5. In your browser, open http://localhost:3000/kitchen and type the kitchen password. Tap the "Sound: off" button so that it says "Sound: on".
6. In another tab, open http://localhost:3000/qr to see the table codes.
7. Connect your phone to the same Wi-Fi as the Mac and scan one of the codes. Order something and watch the kitchen screen.

To stop the app, click the Terminal window and press Control and C together.

Codes printed from your Mac are only for testing. Print the real cards once the app has its own web address.

## The staff Menu page

Open `/menu` on your site, or tap "Menu" on the kitchen screen, and type the kitchen password.

- Switch an item off to hide it from customers, and on to bring it back. Menus already open on phones catch up within about a minute, and an order for a hidden item is refused.
- "Add a new item" takes a name, a price, veg or non-veg, and a photo from your phone. A description is optional.
- "Edit" and "Delete" ask for the owner PIN every time. The switches and "Add a new item" need only the kitchen password. After 5 wrong PINs, editing and deleting pause for 5 minutes.
- "Edit" changes any item, including its photo. "Delete" removes it for good. Past orders keep the name and price they were placed with.
- An item edited or deleted here no longer follows `menu.json`.

If the page says that one step is left, run `database-setup.sql` in Supabase's SQL Editor. Running it again keeps everything that is already saved.

## Files you may want to change

- `menu.json`: restaurant name, currency, dishes and prices. Add `"soldOut": true` to a dish to stop orders for it. Changes show when a customer opens or refreshes the menu, with no restart.
- `settings.json`: number of tables and kitchen password. Restart the app after changing it. Do not change `qrSecret` after printing cards, or every printed code stops working. Keep this file private.

On your own Mac, orders are saved in the `data` folder for 30 days.

## Before real customers use it

The app must run on an online hosting service, so that it works when your Mac is off and on customers' mobile data. Choose a service that keeps saved files (often called a "persistent disk"). Free plans usually erase them and go to sleep when quiet, which could lose orders.

For whoever sets it up: start command `node server.js`, Node 18 or later, no packages to install. Set `DATA_DIR` to the disk's folder, and `PUBLIC_ADDRESS` to the https address. Run one copy only. `npm test` runs the checks.

## The free online version

The app runs on Render. Its private settings are there, under Environment:

- `KITCHEN_PASSWORD` and `QR_SECRET`
- `OWNER_PIN`, 4 to 12 digits, for editing and deleting on the Menu page. Without it, both stay locked. To change the PIN, change it there.
- `SUPABASE_URL` and `SUPABASE_SECRET_KEY`, which connect the app to the database

With the two Supabase settings filled in, orders, customers, visits and changes from the Menu page are saved in Supabase and stay there when Render restarts. The menu then also asks for an optional mobile number. Without them, orders are kept in a file that Render erases, and no number is asked for.

`database-setup.sql` prepares a new Supabase project. To see your customers, open Supabase, then Table Editor, then `customers`. If someone asks to be removed, delete their row there: their visits go too, and their old orders stay without a number.
