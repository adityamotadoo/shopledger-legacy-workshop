const assert = require('node:assert/strict');
const test = require('node:test');

const invoice = require('../lib/invoice');
const pricing = require('../lib/pricing');
const reports = require('../lib/reports');

function requestJson(router, method, url, body) {
  return new Promise(function (resolve, reject) {
    const req = { method, url, body };
    const res = {
      statusCode: 200,
      status: function (code) {
        this.statusCode = code;
        return this;
      },
      json: function (data) {
        resolve({ status: this.statusCode, data });
      }
    };
    router(req, res, function (err) {
      reject(err || new Error('No response for ' + method + ' ' + url));
    });
  });
}

function discountTaxTotal({ discount, tax, total }) {
  return { discount, tax, total };
}

test('invoice and billing agree without a coupon when GST rates resolve the same way', function () {
  const items = [
    { name: 'Rice', price: 100, qty: 2, hsn: '1006', gstRate: 5 },
    { name: 'Ghee', price: 300, qty: 1, hsn: '0405', gstRate: 12 },
    { name: 'Unclassified item', price: 500, qty: 1 }
  ];
  const billed = pricing.computeTotals(items);
  const order = { items, total: billed.total };
  const { rows, ...printed } = invoice.computeInvoiceFigures(order);
  const expected = {
    subtotal: 1000, discount: 0, tax: 136, cgst: 68, sgst: 68, total: 1136
  };

  const { lines, taxable, ...billingTotals } = billed;
  assert.equal(taxable, 1000);
  assert.deepEqual(billingTotals, expected);
  assert.deepEqual(printed, expected);
  assert.deepEqual(lines.map(({ gstPercent, tax }) => [gstPercent, tax]), [[5, 10], [12, 36], [18, 90]]);
  assert.deepEqual(rows.map(({ gstPercent, lineTax }) => [gstPercent, lineTax]), [[5, 10], [12, 36], [18, 90]]);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('the printable invoice matches the khata charge and GST breakdown for a discounted mixed-slab order', async function (t) {
  const store = require('../lib/store');
  const orderRoutes = require('../routes/orders');
  const reportRoutes = require('../routes/reports');
  const db = {
    nextOrderId: 1001,
    products: [
      { id: 1, name: 'Rice', sku: 'RICE', hsn: '1006', price: 100, stock: 10 },
      { id: 2, name: 'Ghee', sku: 'GHEE', hsn: '0405', price: 300, stock: 10 },
      { id: 3, name: 'Tea', sku: 'TEA', hsn: '0902', price: 500, stock: 10 }
    ],
    customers: [{ id: 1, name: 'Asha', creditLimit: 2000 }],
    orders: []
  };
  t.mock.method(store, 'read', function () { return db; });
  const write = t.mock.method(store, 'write', function () {});

  const body = {
    items: [{ id: 1, qty: 2 }, { id: 2, qty: 1 }, { id: 3, qty: 1 }],
    coupon: ' save10 ',
    customerId: 1,
    paymentMode: 'khata'
  };
  const preview = await requestJson(reportRoutes, 'POST', '/pricing/preview', body);
  assert.equal(preview.status, 200);
  const { lines, ...previewTotals } = preview.data.totals;
  assert.deepEqual(previewTotals, {
    subtotal: 1000, discount: 100, taxable: 900, tax: 122.4, cgst: 61.2, sgst: 61.2, total: 1022.4
  });
  assert.deepEqual(lines.map(({ gstPercent, discount, taxable, tax }) => ({
    gstPercent, discount, taxable, tax
  })), [
    { gstPercent: 5, discount: 20, taxable: 180, tax: 9 },
    { gstPercent: 12, discount: 30, taxable: 270, tax: 32.4 },
    { gstPercent: 18, discount: 50, taxable: 450, tax: 81 }
  ]);

  const created = await requestJson(orderRoutes, 'POST', '/orders', body);
  assert.equal(created.status, 201);
  const order = created.data;
  assert.deepEqual(db.orders, [order]);
  assert.equal(write.mock.callCount(), 1);
  assert.equal(write.mock.calls[0].arguments[0], db);
  assert.equal(db.customers[0].totalBilled, 1022.4);
  assert.equal(order.coupon, 'SAVE10');
  assert.equal(order.subtotal, 1000);
  assert.deepEqual(discountTaxTotal(order), { discount: 100, tax: 122.4, total: 1022.4 });
  assert.deepEqual(order.items.map(({ hsn, gstRate }) => [hsn, gstRate]),
    [['1006', undefined], ['0405', undefined], ['0902', undefined]]);

  const { rows, ...printed } = invoice.computeInvoiceFigures(order);
  assert.deepEqual(printed, {
    subtotal: 1000, discount: 100, tax: 122.4, cgst: 61.2, sgst: 61.2, total: 1022.4
  });
  assert.deepEqual(rows.map(({ gstPercent, lineTax }) => [gstPercent, lineTax]), [[5, 9], [12, 32.4], [18, 81]]);

  const html = invoice.render(order);
  assert.match(html, /1006<\/td><td class="r">2<\/td><td class="r">₹100\.00<\/td><td class="r">5%<\/td><td class="r">₹9\.00<\/td>/);
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">₹122\.40<\/td>/);
  assert.match(html, /Coupon Discount \(SAVE10\)<\/td><td class="r"[^>]*>-₹100\.00<\/td>/);
  assert.match(html, /Invoice Total<\/td><td class="r">₹1022\.40<\/td>/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
});

test('a percentage coupon reduces GST before reconciliation even when the grand total would agree', function () {
  const items = [
    { price: 100, qty: 2, gstRate: 5 },
    { price: 300, qty: 1, gstRate: 12 },
    { price: 500, qty: 1, gstRate: 18 }
  ];
  const coupon = 'SAVE10';
  const billed = pricing.computeTotals(items, coupon);
  const order = { id: 1001, date: '01/11/2021', items, coupon, ...billed };
  const printed = invoice.computeInvoiceFigures(order);

  assert.deepEqual(discountTaxTotal(billed), { discount: 100, tax: 122.4, total: 1022.4 });
  assert.deepEqual(discountTaxTotal(printed), { discount: 100, tax: 122.4, total: 1022.4 });
  assert.deepEqual(printed.rows.map(({ lineTax }) => lineTax), [9, 32.4, 81]);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
  assert.deepEqual(reports.getGstReconciliation({ orders: [order] }), {
    totalChecked: 1,
    mismatchCount: 0,
    totalDelta: 0,
    rows: [{
      orderId: 1001,
      date: '01/11/2021',
      customer: 'Walk-in',
      coupon: 'SAVE10',
      ledgerSubtotal: 1000,
      ledgerDiscount: 100,
      ledgerTax: 122.4,
      ledgerTotal: 1022.4,
      invoiceDiscount: 100,
      invoiceTax: 122.4,
      invoiceTotal: 1022.4,
      delta: 0,
      matched: true
    }]
  });
});

const gstCases = [
  {
    description: 'the invoice accepts a decimal GST override',
    gstRate: 0.05,
    expected: { gstPercent: 5, tax: 5, total: 105 }
  },
  {
    description: 'the invoice honors an explicit zero GST rate',
    gstRate: 0,
    expected: { gstPercent: 0, tax: 0, total: 100 }
  }
];

for (const example of gstCases) {
  test(example.description, function () {
    const items = [{ price: 100, qty: 1, hsn: '0405', gstRate: example.gstRate }];
    const { lines, tax: billedTax, total: billedTotal } = pricing.computeTotals(items);
    const { rows, tax: printedTax, total: printedTotal } = invoice.computeInvoiceFigures({ items });

    assert.deepEqual({ gstPercent: lines[0].gstPercent, tax: billedTax, total: billedTotal }, example.expected);
    assert.deepEqual({ gstPercent: rows[0].gstPercent, tax: printedTax, total: printedTotal }, example.expected);
  });
}

const couponCases = [
  {
    description: 'an eligible flat coupon reduces invoice GST',
    coupon: 'FLAT50', price: 500,
    expected: { discount: 50, tax: 81, total: 531 }
  },
  {
    description: 'the invoice honors the SAVE10 discount cap',
    coupon: 'SAVE10', price: 2000,
    expected: { discount: 150, tax: 333, total: 2183 }
  },
  {
    description: 'the invoice skips a below-minimum flat coupon',
    coupon: 'FLAT50', price: 40,
    expected: { discount: 0, tax: 7.2, total: 47.2 }
  },
  {
    description: 'the invoice skips a coupon that billing treats as expired',
    coupon: 'DIWALI20', price: 1000,
    expected: { discount: 0, tax: 180, total: 1180 }
  },
  {
    description: 'the invoice normalizes a stored coupon code like billing does',
    coupon: ' save10 ', price: 1000,
    expected: { discount: 100, tax: 162, total: 1062 }
  }
];

for (const { description, coupon, price, expected } of couponCases) {
  test(description, function () {
    const items = [{ price, qty: 1, gstRate: 18 }];

    assert.deepEqual(discountTaxTotal(pricing.computeTotals(items, coupon)), expected);
    assert.deepEqual(discountTaxTotal(invoice.computeInvoiceFigures({ items, coupon })), expected);
  });
}

test('a saved order retains its billed discount after the coupon expires', function () {
  const order = {
    items: [{ price: 1000, qty: 1, gstRate: 18 }],
    coupon: 'DIWALI20',
    subtotal: 1000,
    discount: 200,
    tax: 144,
    total: 944
  };
  const printed = invoice.computeInvoiceFigures(order);

  assert.deepEqual(discountTaxTotal(printed), { discount: 200, tax: 144, total: 944 });
  assert.equal(printed.rows[0].lineTax, 144);
  assert.equal(reports.getGstReconciliation({ orders: [order] }).rows[0].matched, true);
});

test('a saved zero discount takes precedence over the current coupon rules', function () {
  const order = {
    items: [{ price: 1000, qty: 1, gstRate: 18 }],
    coupon: 'SAVE10',
    discount: 0,
    tax: 180,
    total: 1180
  };

  assert.deepEqual(discountTaxTotal(invoice.computeInvoiceFigures(order)), {
    discount: 0, tax: 180, total: 1180
  });
});

test('the invoice sums rounded line taxes and splits GST like billing', function () {
  const items = [{ price: 0.10, qty: 1, gstRate: 5 }, { price: 0.10, qty: 1, gstRate: 5 }];
  const billed = pricing.computeTotals(items);
  const order = { items, total: billed.total };
  const printed = invoice.computeInvoiceFigures(order);

  assert.deepEqual(billed.lines.map(({ tax }) => tax), [0.01, 0.01]);
  assert.deepEqual(printed.rows.map(({ lineTax }) => lineTax), [0.01, 0.01]);
  assert.deepEqual(
    { tax: billed.tax, cgst: billed.cgst, sgst: billed.sgst, total: billed.total },
    { tax: 0.02, cgst: 0.01, sgst: 0.01, total: 0.22 }
  );
  assert.deepEqual(
    { tax: printed.tax, cgst: printed.cgst, sgst: printed.sgst, total: printed.total },
    { tax: 0.02, cgst: 0.01, sgst: 0.01, total: 0.22 }
  );
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('CURRENT BEHAVIOUR: rounded billing line discounts can exceed the cart discount by a paise', function () {
  const items = [{ price: 0.10, qty: 1, gstRate: 18 }, { price: 0.10, qty: 1, gstRate: 18 }];
  const coupon = 'WELCOME';
  const billed = pricing.computeTotals(items, coupon);
  const printed = invoice.computeInvoiceFigures({ items, coupon });

  assert.deepEqual(billed.lines.map(({ discount, taxable, net }) => ({ discount, taxable, net })), [
    { discount: 0.01, taxable: 0.09, net: 0.11 },
    { discount: 0.01, taxable: 0.09, net: 0.11 }
  ]);
  assert.equal(billed.taxable, 0.19);
  assert.deepEqual(discountTaxTotal(billed), { discount: 0.01, tax: 0.04, total: 0.23 });
  assert.deepEqual(discountTaxTotal(printed), { discount: 0.01, tax: 0.04, total: 0.23 });
});

test('GST reconciliation skips cancelled orders and adds absolute total differences', function () {
  const items = [{ price: 100, qty: 1, gstRate: 18 }];
  const stored = { items, subtotal: 100, discount: 0, tax: 18 };
  const db = {
    orders: [
      { ...stored, id: 1, status: 'completed', total: 110 },
      { ...stored, id: 2, status: 'pending', total: 120 },
      { ...stored, id: 3, status: 'cancelled', total: 0 },
      { ...stored, id: 4, total: 118 }
    ]
  };
  const { rows, ...summary } = reports.getGstReconciliation(db);

  assert.deepEqual(summary, { totalChecked: 3, mismatchCount: 2, totalDelta: 10 });
  assert.deepEqual(rows.map(({ orderId, delta, matched }) => ({ orderId, delta, matched })), [
    { orderId: 1, delta: 8, matched: false },
    { orderId: 2, delta: -2, matched: false },
    { orderId: 4, delta: 0, matched: true }
  ]);
});
