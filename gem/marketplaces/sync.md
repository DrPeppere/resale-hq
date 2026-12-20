# Marketplace sync: read items and orders

The receiver needs a current picture of every marketplace: what is listed, what sold, and what the orders
look like. This run only reads — change nothing on any marketplace.

## Output
Write ONE file, `_sync-incoming.json` in the working directory (the inbox), exactly this shape:

    {
      "items": [
        {"title": "...", "marketplace": "ebay|poshmark|vinted|mercari", "status": "listed|sold",
         "price": 0, "created": "YYYY-MM-DD", "imageUrl": "https://..."}
      ],
      "orders": [
        {"title": "...", "soldDate": "YYYY-MM-DD", "soldPrice": 0, "marketplace": "...",
         "status": "paid|shipped|delivered|cancelled|...", "imageUrl": "https://..."}
      ]
    }

- `items` = every ACTIVE listing on each marketplace (status "listed") plus recent SOLD ones you can see
  (status "sold") — sold items often drop off the active list, so include them when the sales pages show them.
- `orders` = every sale you can read, newest first if the site allows. Keep the site's own status text.
- Titles exactly as the marketplace shows them (match by brand + key words later; do not clean them up).
- `imageUrl`: the listing's own photo URL when easy to get (from the listing link), else "".
- Dates as YYYY-MM-DD. Prices as plain numbers.

## Where to read (per marketplace, skip ones not in the task)
- **eBay**: Seller Hub > Listings (Active) for active rows; Seller Hub > Orders for sales.
- **Poshmark**: My Closet (active listings); My Sales for sales.
- **Vinted**: Wardrobe / My items (active); My sales for sales.
- **Mercari**: My Mercari > Selling (active); My Mercari > Sales for sales.

## How to read fast
- Use find/get_page_text rather than screenshots. Set the largest page size offered and page through until a
  page is empty or repeats. Do not open every listing; one row per listing is enough.
- If a marketplace signs out or errors, skip it and say so in your reply.
- Write the file once, at the end, with everything you collected. Valid JSON, no comments, no trailing commas.

## Reply
One line: how many items and orders per marketplace, and anything you could not read. Close every tab.