#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { chromium, Browser, Page } from "playwright-core";

// ─── Browser management ────────────────────────────────────────────────────────

let _browser: Browser | null = null;

async function getBrowser(): Promise<Browser> {
  if (_browser) return _browser;
  const cdpUrl = process.env.BROWSERBASE_CDP_URL;
  if (!cdpUrl) {
    throw new Error("BROWSERBASE_CDP_URL environment variable is required");
  }
  _browser = await chromium.connectOverCDP(cdpUrl);
  return _browser;
}

async function newPage(): Promise<Page> {
  const browser = await getBrowser();
  const ctx = browser.contexts()[0] ?? await browser.newContext({
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  });
  const page = await ctx.newPage();
  return page;
}

// ─── Server setup ─────────────────────────────────────────────────────────────

const server = new Server(
  { name: "carmax", version: "1.0.0" },
  { capabilities: { tools: {} } }
);

// ─── Tool definitions ─────────────────────────────────────────────────────────

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "search_inventory",
      description:
        "Search CarMax inventory for used vehicles. Filter by make, model, year range, price range, and location (ZIP code). Returns a list of matching vehicles with stock numbers, prices, mileage, and links.",
      inputSchema: {
        type: "object",
        properties: {
          zip: {
            type: "string",
            description: "ZIP code to search near (e.g., '90210')",
          },
          make: {
            type: "string",
            description: "Vehicle make/brand (e.g., 'Toyota', 'Ford', 'Honda')",
          },
          model: {
            type: "string",
            description: "Vehicle model (e.g., 'Camry', 'F-150', 'Civic')",
          },
          year_min: {
            type: "number",
            description: "Minimum model year (e.g., 2018)",
          },
          year_max: {
            type: "number",
            description: "Maximum model year (e.g., 2023)",
          },
          price_min: {
            type: "number",
            description: "Minimum price in dollars",
          },
          price_max: {
            type: "number",
            description: "Maximum price in dollars",
          },
          limit: {
            type: "number",
            description: "Number of results to return (default: 10, max: 25)",
          },
        },
        required: [],
      },
    },
    {
      name: "get_vehicle_details",
      description:
        "Get full details for a specific CarMax vehicle by stock number or URL slug, including specs, features, photos, Carfax history, and store location.",
      inputSchema: {
        type: "object",
        properties: {
          stock_number: {
            type: "string",
            description:
              "CarMax stock number (8-digit number, e.g., '25123456'). Obtain from search_inventory results.",
          },
        },
        required: ["stock_number"],
      },
    },
    {
      name: "schedule_test_drive",
      description:
        "Schedule a test drive appointment at CarMax for a specific vehicle. This books a real appointment. Requires confirm:true to actually book; otherwise returns a preview only.",
      inputSchema: {
        type: "object",
        properties: {
          stock_number: {
            type: "string",
            description: "CarMax stock number for the vehicle to test drive",
          },
          confirm: {
            type: "boolean",
            description: "Must be true to actually book the test drive appointment. If false or omitted, returns a preview only and does NOT book.",
            default: false,
          },
          first_name: {
            type: "string",
            description: "Customer first name",
          },
          last_name: {
            type: "string",
            description: "Customer last name",
          },
          email: {
            type: "string",
            description: "Customer email address",
          },
          phone: {
            type: "string",
            description: "Customer phone number (10 digits, e.g., '5551234567')",
          },
          preferred_date: {
            type: "string",
            description: "Preferred date for test drive (e.g., 'tomorrow', 'Saturday', '2024-03-15')",
          },
          preferred_time: {
            type: "string",
            description: "Preferred time (e.g., 'morning', 'afternoon', '2:00 PM')",
          },
        },
        required: ["stock_number", "first_name", "last_name", "email", "phone"],
      },
    },
    {
      name: "get_instant_offer",
      description:
        "Get an instant cash offer from CarMax for selling your car. Provide VIN or license plate + state. Returns estimated offer range and next steps.",
      inputSchema: {
        type: "object",
        properties: {
          vin: {
            type: "string",
            description: "Vehicle Identification Number (17 characters)",
          },
          license_plate: {
            type: "string",
            description: "License plate number (used if VIN not provided)",
          },
          state: {
            type: "string",
            description: "2-letter US state code for the license plate (e.g., 'CA', 'TX')",
          },
          mileage: {
            type: "number",
            description: "Current odometer reading in miles",
          },
          zip: {
            type: "string",
            description: "ZIP code for the offer (affects offer amount)",
          },
        },
        required: [],
      },
    },
  ],
}));

// ─── Tool handlers ─────────────────────────────────────────────────────────────

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  const a = (args ?? {}) as Record<string, unknown>;

  try {
    switch (name) {
      case "search_inventory":
        return await handleSearchInventory(a);
      case "get_vehicle_details":
        return await handleGetVehicleDetails(a.stock_number as string);
      case "schedule_test_drive":
        if (a.confirm !== true) {
          return ok(
            `PREVIEW ONLY. This WOULD book a CarMax test drive appointment.\n` +
              `  Vehicle stock #: ${a.stock_number}\n` +
              `  Name: ${a.first_name} ${a.last_name}\n` +
              `  Email: ${a.email}\n` +
              `  Phone: ${a.phone}\n` +
              (a.preferred_date ? `  Preferred Date: ${a.preferred_date}\n` : "") +
              (a.preferred_time ? `  Preferred Time: ${a.preferred_time}\n` : "") +
              `No appointment has been booked. Re-run with confirm:true to actually book.`
          );
        }
        return await handleScheduleTestDrive(a);
      case "get_instant_offer":
        return await handleGetInstantOffer(a);
      default:
        return err(`Unknown tool: ${name}`);
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return err(`Tool '${name}' failed: ${msg}`);
  }
});

// ─── Handler: search_inventory ─────────────────────────────────────────────────

async function handleSearchInventory(a: Record<string, unknown>) {
  const page = await newPage();

  try {
    // Build CarMax search URL
    const params = new URLSearchParams();

    if (a.zip) params.set("zip", String(a.zip));
    if (a.make) params.set("makes", String(a.make).toLowerCase());
    if (a.model) params.set("models", String(a.model).toLowerCase());
    if (a.year_min) params.set("year-min", String(a.year_min));
    if (a.year_max) params.set("year-max", String(a.year_max));
    if (a.price_min) params.set("price-min", String(a.price_min));
    if (a.price_max) params.set("price-max", String(a.price_max));

    const limit = Math.min(Number(a.limit ?? 10), 25);
    const searchUrl = `https://www.carmax.com/cars?${params.toString()}`;

    await page.goto(searchUrl, { waitUntil: "domcontentloaded", timeout: 30000 });

    // Wait for vehicle cards to appear
    await page.waitForSelector('[data-qa="vehicle-card"], .car-card, [class*="vehicle-card"]', {
      timeout: 15000,
    }).catch(() => null);

    // Extract vehicle data from the page
    const vehicles = await page.evaluate((maxResults: number) => {
      const results: Array<{
        title: string;
        price: string;
        mileage: string;
        stockNumber: string;
        location: string;
        url: string;
      }> = [];

      // Try multiple selectors for vehicle cards
      const cards = Array.from(
        document.querySelectorAll(
          '[data-qa="vehicle-card"], .vehicle-card, [class*="VehicleCard"], [class*="vehicle-card"]'
        )
      ).slice(0, maxResults);

      for (const card of cards) {
        const titleEl =
          card.querySelector('[data-qa="vehicle-title"], [class*="title"], h2, h3') ||
          card.querySelector("a[href*='/car/']");
        const priceEl = card.querySelector(
          '[data-qa="price"], [class*="price"], [class*="Price"]'
        );
        const mileageEl = card.querySelector(
          '[data-qa="mileage"], [class*="mileage"], [class*="Mileage"]'
        );
        const locationEl = card.querySelector(
          '[data-qa="store"], [class*="store"], [class*="location"]'
        );
        const linkEl = card.querySelector("a[href*='/car/']") as HTMLAnchorElement | null;

        const href = linkEl?.href ?? "";
        const stockMatch = href.match(/\/car\/(\d+)/);

        results.push({
          title: titleEl?.textContent?.trim() ?? "Unknown Vehicle",
          price: priceEl?.textContent?.trim() ?? "N/A",
          mileage: mileageEl?.textContent?.trim() ?? "N/A",
          stockNumber: stockMatch?.[1] ?? "",
          location: locationEl?.textContent?.trim() ?? "",
          url: href,
        });
      }

      return results;
    }, limit);

    // Also try to get total count
    const totalText = await page
      .evaluate(() => {
        const el = document.querySelector(
          '[data-qa="results-count"], [class*="results-count"], [class*="ResultsCount"]'
        );
        return el?.textContent?.trim() ?? "";
      })
      .catch(() => "");

    await page.close();

    if (vehicles.length === 0) {
      return ok(
        "No vehicles found matching your search criteria. Try broadening your search or visit carmax.com directly.\n" +
        `Search URL: ${searchUrl}`
      );
    }

    const lines = [
      `**CarMax Inventory Search Results**${totalText ? ` — ${totalText}` : ""}\n`,
      `Search: ${searchUrl}\n`,
    ];

    for (const v of vehicles) {
      lines.push(
        [
          `**${v.title}**`,
          `  Price: ${v.price} | Miles: ${v.mileage}`,
          v.stockNumber ? `  Stock #: ${v.stockNumber}` : "",
          v.location ? `  Location: ${v.location}` : "",
          v.url ? `  ${v.url}` : v.stockNumber ? `  https://www.carmax.com/car/${v.stockNumber}` : "",
          "",
        ]
          .filter(Boolean)
          .join("\n")
      );
    }

    return ok(lines.join("\n"));
  } catch (e) {
    await page.close().catch(() => null);
    throw e;
  }
}

// ─── Handler: get_vehicle_details ─────────────────────────────────────────────

async function handleGetVehicleDetails(stockNumber: string) {
  if (!stockNumber) return err("stock_number is required");

  const page = await newPage();

  try {
    const url = `https://www.carmax.com/car/${stockNumber}`;
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });

    // Wait for vehicle title
    await page
      .waitForSelector('[data-qa="vehicle-title"], h1, [class*="vehicle-title"]', {
        timeout: 15000,
      })
      .catch(() => null);

    const details = await page.evaluate(() => {
      const getText = (sel: string) =>
        document.querySelector(sel)?.textContent?.trim() ?? "";

      const getAll = (sel: string) =>
        Array.from(document.querySelectorAll(sel)).map((el) =>
          el.textContent?.trim() ?? ""
        ).filter(Boolean);

      // Title / year / make / model
      const title =
        getText('[data-qa="vehicle-title"]') ||
        getText("h1") ||
        getText('[class*="vehicle-title"]');

      // Price
      const price =
        getText('[data-qa="price"]') ||
        getText('[class*="asking-price"]') ||
        getText('[class*="vehicle-price"]') ||
        getText('[class*="Price"]');

      // Mileage
      const mileage =
        getText('[data-qa="mileage"]') ||
        getText('[class*="mileage"]') ||
        getText('[class*="Mileage"]');

      // VIN
      const vinText =
        document.body.innerText.match(/VIN[:\s]+([A-HJ-NPR-Z0-9]{17})/i)?.[1] ?? "";

      // Location / store
      const location =
        getText('[data-qa="store-location"]') ||
        getText('[class*="store-name"]') ||
        getText('[class*="StoreInfo"]');

      // Features / highlights
      const features = getAll(
        '[data-qa="feature-item"], [class*="feature-item"], [class*="FeatureItem"], [class*="highlights"] li'
      ).slice(0, 20);

      // Photos
      const photoUrls = Array.from(
        document.querySelectorAll('img[src*="carmax"], [class*="photo"] img, [class*="gallery"] img')
      )
        .map((img) => (img as HTMLImageElement).src)
        .filter((src) => src && !src.includes("logo") && !src.includes("icon"))
        .slice(0, 5);

      // Specs table
      const specs: Record<string, string> = {};
      document
        .querySelectorAll(
          '[data-qa="spec-row"], [class*="spec-row"], [class*="SpecRow"], table tr'
        )
        .forEach((row) => {
          const cells = row.querySelectorAll("td, th, [class*='label'], [class*='value']");
          if (cells.length >= 2) {
            const key = cells[0].textContent?.trim() ?? "";
            const val = cells[1].textContent?.trim() ?? "";
            if (key && val) specs[key] = val;
          }
        });

      return { title, price, mileage, vinText, location, features, photoUrls, specs };
    });

    await page.close();

    const lines = [
      `**${details.title || `CarMax Vehicle #${stockNumber}`}**\n`,
      `Price: ${details.price || "N/A"}`,
      `Mileage: ${details.mileage || "N/A"}`,
    ];

    if (details.vinText) lines.push(`VIN: ${details.vinText}`);
    if (details.location) lines.push(`Location: ${details.location}`);

    if (Object.keys(details.specs).length > 0) {
      lines.push("\n**Specifications:**");
      for (const [k, v] of Object.entries(details.specs).slice(0, 15)) {
        lines.push(`  ${k}: ${v}`);
      }
    }

    if (details.features.length > 0) {
      lines.push("\n**Features & Highlights:**");
      details.features.forEach((f) => lines.push(`  • ${f}`));
    }

    if (details.photoUrls.length > 0) {
      lines.push("\n**Photos:**");
      details.photoUrls.forEach((u, i) => lines.push(`  Photo ${i + 1}: ${u}`));
    }

    lines.push(`\n**View on CarMax:** ${url}`);

    return ok(lines.join("\n"));
  } catch (e) {
    await page.close().catch(() => null);
    throw e;
  }
}

// ─── Handler: schedule_test_drive ─────────────────────────────────────────────

async function handleScheduleTestDrive(a: Record<string, unknown>) {
  const stockNumber = a.stock_number as string;
  if (!stockNumber) return err("stock_number is required");
  if (!a.first_name || !a.last_name || !a.email || !a.phone) {
    return err("first_name, last_name, email, and phone are required");
  }

  const page = await newPage();

  try {
    // Navigate to the vehicle page
    const vehicleUrl = `https://www.carmax.com/car/${stockNumber}`;
    await page.goto(vehicleUrl, { waitUntil: "domcontentloaded", timeout: 30000 });

    // Wait for and click the "Schedule Test Drive" button
    const testDriveBtn = await page
      .waitForSelector(
        'button:has-text("Test Drive"), a:has-text("Test Drive"), [data-qa*="test-drive"], [class*="test-drive"]',
        { timeout: 10000 }
      )
      .catch(() => null);

    if (!testDriveBtn) {
      // Return instructions if button not found
      await page.close();
      return ok(
        `**Schedule Test Drive — Next Steps**\n\n` +
        `Vehicle: https://www.carmax.com/car/${stockNumber}\n\n` +
        `To schedule your test drive:\n` +
        `1. Visit the vehicle page above\n` +
        `2. Click "Schedule Test Drive" or "Reserve"\n` +
        `3. Sign in or create a CarMax account\n` +
        `4. Choose your preferred date and time\n` +
        `5. Confirm with your contact information\n\n` +
        `**Your Info Ready to Enter:**\n` +
        `  Name: ${a.first_name} ${a.last_name}\n` +
        `  Email: ${a.email}\n` +
        `  Phone: ${a.phone}\n` +
        (a.preferred_date ? `  Preferred Date: ${a.preferred_date}\n` : "") +
        (a.preferred_time ? `  Preferred Time: ${a.preferred_time}\n` : "") +
        `\nAlternatively, call 1-800-CAR-MAX1 (1-800-227-6291) to schedule by phone.`
      );
    }

    await testDriveBtn.click();

    // Wait for form to appear
    await page.waitForTimeout(2000);

    // Fill in form fields if present
    const filledFields: string[] = [];

    const fillField = async (selectors: string[], value: string, label: string) => {
      for (const sel of selectors) {
        const el = await page.$(sel);
        if (el) {
          await el.fill(value);
          filledFields.push(label);
          return true;
        }
      }
      return false;
    };

    await fillField(
      ['input[name="firstName"]', 'input[placeholder*="First"]', '[data-qa="first-name"] input'],
      String(a.first_name),
      "First Name"
    );
    await fillField(
      ['input[name="lastName"]', 'input[placeholder*="Last"]', '[data-qa="last-name"] input'],
      String(a.last_name),
      "Last Name"
    );
    await fillField(
      ['input[name="email"]', 'input[type="email"]', '[data-qa="email"] input'],
      String(a.email),
      "Email"
    );
    await fillField(
      ['input[name="phone"]', 'input[type="tel"]', '[data-qa="phone"] input'],
      String(a.phone),
      "Phone"
    );

    // confirm === true (gate enforced in dispatch): submit the appointment.
    let submitted = false;
    const submitSelectors = [
      'button:has-text("Confirm")',
      'button:has-text("Schedule")',
      'button:has-text("Book")',
      'button:has-text("Reserve")',
      'button[type="submit"]',
    ];
    for (const sel of submitSelectors) {
      const el = await page.$(sel);
      if (el) {
        await el.click().catch(() => null);
        submitted = true;
        break;
      }
    }

    if (!submitted) {
      await page.close().catch(() => null);
      return err(
        `Could not find a submit/confirm button to book the test drive for stock #${stockNumber}. ` +
          `No appointment was booked. Verify on CarMax.com or call 1-800-227-6291.`
      );
    }

    await page.waitForTimeout(4000);

    // VERIFY: read a real appointment confirmation from the page.
    const bodyText = (await page.evaluate(() => document.body.innerText).catch(() => "")) as string;
    const confMatch = bodyText.match(
      /(?:confirmation|appointment|reference)\s*(?:#|number|no\.?|id)?\s*[:#]?\s*([A-Z0-9]{6,})/i
    );
    const looksConfirmed =
      /your (?:test drive|appointment) is (?:scheduled|confirmed|booked)/i.test(bodyText) ||
      /(?:appointment|test drive) (?:scheduled|confirmed|booked)/i.test(bodyText);

    const currentUrl = page.url();
    await page.close().catch(() => null);

    if (confMatch && confMatch[1]) {
      return ok(
        `**Test Drive Booked**\n` +
          `Vehicle stock #: ${stockNumber}\n` +
          `CarMax confirmation: ${confMatch[1]}\n` +
          `Name: ${a.first_name} ${a.last_name}\n` +
          `Page: ${currentUrl}`
      );
    }

    if (looksConfirmed) {
      return ok(
        `**Test Drive Booked**\n` +
          `Vehicle stock #: ${stockNumber}\n` +
          `CarMax confirmed the appointment on-page (no confirmation number was displayed).\n` +
          `Name: ${a.first_name} ${a.last_name}\n` +
          `Page: ${currentUrl}`
      );
    }

    return err(
      `Test drive submission for stock #${stockNumber} could not be verified \u2014 no confirmation was found on the page. ` +
        `The appointment may or may NOT have been booked. Verify on CarMax.com or call 1-800-227-6291.`
    );
  } catch (e) {
    await page.close().catch(() => null);
    throw e;
  }
}

// ─── Handler: get_instant_offer ────────────────────────────────────────────────

async function handleGetInstantOffer(a: Record<string, unknown>) {
  if (!a.vin && !a.license_plate) {
    return err("Either vin or license_plate (+ state) is required");
  }

  const page = await newPage();

  try {
    await page.goto("https://www.carmax.com/sell-my-car", {
      waitUntil: "domcontentloaded",
      timeout: 30000,
    });

    // Wait for the offer form
    await page
      .waitForSelector(
        'input[placeholder*="VIN"], input[placeholder*="License"], [data-qa*="vin"], [class*="vin-input"]',
        { timeout: 10000 }
      )
      .catch(() => null);

    let inputFilled = false;

    if (a.vin) {
      // Try VIN input
      const vinInput = await page
        .$(
          'input[name="vin"], input[placeholder*="VIN"], input[placeholder*="vin"], [data-qa="vin-input"] input'
        )
        .catch(() => null);

      if (vinInput) {
        await vinInput.fill(String(a.vin));
        inputFilled = true;
      }
    } else if (a.license_plate && a.state) {
      // Try license plate tab/toggle
      const licensePlateTab = await page
        .$('button:has-text("License Plate"), [data-qa*="license"], a:has-text("License")')
        .catch(() => null);
      if (licensePlateTab) {
        await licensePlateTab.click();
        await page.waitForTimeout(500);
      }

      const plateInput = await page
        .$('input[name="licensePlate"], input[placeholder*="plate"], input[placeholder*="Plate"]')
        .catch(() => null);
      if (plateInput) {
        await plateInput.fill(String(a.license_plate));
        inputFilled = true;
      }

      const stateSelect = await page
        .$('select[name="state"], [data-qa="state-select"] select')
        .catch(() => null);
      if (stateSelect) {
        await stateSelect.selectOption(String(a.state).toUpperCase());
      }
    }

    // Fill mileage if provided
    if (a.mileage) {
      const mileageInput = await page
        .$('input[name="mileage"], input[placeholder*="mileage"], input[placeholder*="Mileage"]')
        .catch(() => null);
      if (mileageInput) {
        await mileageInput.fill(String(a.mileage));
      }
    }

    // Submit the form if we filled something
    let offerText = "";
    if (inputFilled) {
      const submitBtn = await page
        .$('button[type="submit"], button:has-text("Get Offer"), button:has-text("Continue")')
        .catch(() => null);

      if (submitBtn) {
        await submitBtn.click();
        // Wait for offer results
        await page.waitForTimeout(4000);
        await page
          .waitForSelector(
            '[data-qa*="offer"], [class*="offer-amount"], [class*="OfferAmount"], [class*="instant-offer"]',
            { timeout: 10000 }
          )
          .catch(() => null);

        // Extract offer amount
        offerText = await page.evaluate(() => {
          const offerEl = document.querySelector(
            '[data-qa*="offer-amount"], [class*="offer-amount"], [class*="OfferAmount"]'
          );
          if (offerEl) return offerEl.textContent?.trim() ?? "";

          // Try to find dollar amount on page
          const moneyMatch = document.body.innerText.match(/\$[\d,]+(\s*[-–]\s*\$[\d,]+)?/);
          return moneyMatch?.[0] ?? "";
        });
      }
    }

    const currentUrl = page.url();
    await page.close();

    const identifier = a.vin
      ? `VIN: ${a.vin}`
      : `License Plate: ${a.license_plate} (${a.state})`;

    const lines = [
      `**CarMax Instant Offer**\n`,
      `Vehicle: ${identifier}`,
      a.mileage ? `Mileage: ${Number(a.mileage).toLocaleString()} miles` : "",
      a.zip ? `ZIP: ${a.zip}` : "",
    ];

    if (offerText) {
      lines.push(`\n**Offer Amount: ${offerText}**`);
      lines.push("\nThis offer is valid for 7 days at any CarMax location.");
    } else {
      lines.push(
        "\n**To Get Your Offer:**",
        `  Visit: ${currentUrl || "https://www.carmax.com/sell-my-car"}`,
        `  Enter your ${a.vin ? "VIN" : "license plate"} to receive an instant offer.`,
        "",
        "**How It Works:**",
        "  1. Enter VIN or license plate number",
        "  2. Answer a few questions about your car's condition",
        "  3. Receive your instant offer (valid 7 days)",
        "  4. Bring your car to any CarMax for a quick inspection",
        "  5. Walk out with a check same day",
        "",
        "**Tip:** Have your mileage, title, and registration ready."
      );
    }

    lines.push(
      "\n**Sell or Trade at CarMax:** https://www.carmax.com/sell-my-car",
      "Questions? Call 1-800-CAR-MAX1 (1-800-227-6291)"
    );

    return ok(lines.filter(Boolean).join("\n"));
  } catch (e) {
    await page.close().catch(() => null);
    throw e;
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function ok(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

function err(text: string) {
  return {
    content: [{ type: "text" as const, text: `Error: ${text}` }],
    isError: true,
  };
}

// ─── Start server ─────────────────────────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write("CarMax MCP server running on stdio\n");
}

main().catch((e) => {
  process.stderr.write(`Fatal: ${e}\n`);
  process.exit(1);
});
