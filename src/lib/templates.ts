export interface EmailTemplate {
  id: string;
  label: string;
  subject: string;
  body: string;
  // Lead stages this template applies to; undefined = always shown
  stages?: string[];
}

export interface TemplateContext {
  companyName?: string;
  contactName?: string;
  contactEmail?: string;
  threadSubject?: string;
  standards?: string[];
  mandays?: number;
  totalAmount?: number;
  quoteLink?: string;
  quoteNumber?: string;
  quoteDate?: string;
  program?: string;
  quoteItems?: string;
  standard?: string;
  enquiryType?: string;
}

const TEMPLATES: EmailTemplate[] = [
  {
    id: "recert-outreach",
    label: "Recertification outreach",
    stages: ["CERTIFIED"],
    subject: "Recertification audit — {{companyName}}",
    body: `Hi {{contactName}},

I hope this message finds you well. I'm writing regarding the upcoming recertification audit for {{companyName}}.

Based on your current scope{{#standards}} ({{standards}}){{/standards}}, we'd like to schedule the audit at your earliest convenience. Please let me know your preferred dates and the current headcount so we can finalize the quotation.

Looking forward to your reply.

Best regards,
Audit Team
KGS Africa`,
  },
  {
    id: "quote-send",
    label: "Send quotation",
    stages: ["NEW", "QUOTED"],
    subject: "Quotation {{quoteNumber}} — {{companyName}}",
    body: `Dear {{contactName}} Ji,

In reference to the discussion with our representative, the formal proposal is being mailed herewith for your kind consideration.

{{#standard}}Standard: {{standard}}
{{/standard}}{{#enquiryType}}Enquiry type: {{enquiryType}}
{{/enquiryType}}
{{#quoteItems}}{{quoteItems}}

{{/quoteItems}}Total cost (R): {{totalAmount}}

1. Year 1 - Documentation, Implementation and Support
   - ISO 9001 IQA Training
   - Preparation of Documentation & Implementation
   - Preparation of Quality Policy and guide management on policy commitments and standard requirements
   - Context and Risk Assessment
   - Process for Quality Management system
   - Process for management system documentation and control
   - Preparation of Objectives & Targets and Action Plans
   - Preparation of Work Instructions, internal audit checklist, NC and Corrective action report format, and any other document needed for effective implementation of QMS
   - Implementation of QMS
   - Shadow Audit
   - Support during Certification Audit

2. Annual Support:
   - Training
   - Internal Audit
   - MRM
   - NC's Closure Support

The above-mentioned cost excludes Govt. applicable taxes (presently @ 18%), which shall be borne by you.

Pl. Note: The travel expense, stay arrangement etc for the faculty trainers will be borne on actual basis.

We look forward to working with {{companyName}} as your partner for achieving targets and excellence in your products, processes and people.

Best regards,
Audit Team
KGS Africa`,
  },
  {
    id: "quote-followup",
    label: "Quote follow-up",
    stages: ["QUOTED"],
    subject: "Following up on quotation {{quoteNumber}}",
    body: `Hi {{contactName}},

I wanted to follow up on the quotation we sent over for {{companyName}}. Has your team had a chance to review it?

If everything looks good, just reply to this email and we'll get the audit scheduled — no forms or portals needed.

Happy to jump on a quick call if you'd like to discuss any details.

Best regards,
Audit Team
KGS Africa`,
  },
  {
    id: "audit-scheduled",
    label: "Audit scheduled",
    stages: ["QUOTED", "AUDIT_SCHEDULED"],
    subject: "Audit scheduled — {{companyName}}",
    body: `Hi {{contactName}},

Great news — your audit for {{companyName}} has been scheduled.

Our lead auditor will reach out shortly with the confirmed date, agenda, and any documentation we need from your side beforehand.

If anything changes on your end, please let us know as soon as possible.

Best regards,
Audit Team
KGS Africa`,
  },
  {
    id: "general-reply",
    label: "General reply",
    subject: "Re: {{threadSubject}}",
    body: `Hi {{contactName}},

Thank you for your email. We'll review the details and get back to you shortly.

Best regards,
Audit Team
KGS Africa`,
  },
];

// Minimal {{var}} / {{#section}}…{{/section}} template renderer (no deps).
function render(template: string, ctx: TemplateContext): string {
  const sections: Record<string, boolean> = {
    "#standards": !!ctx.standards?.length,
    "#quoteDetails": !!(ctx.quoteNumber || ctx.totalAmount),
    "#quoteItems": !!ctx.quoteItems,
    "#standard": !!ctx.standard,
    "#enquiryType": !!ctx.enquiryType,
    "#mandays": ctx.mandays != null,
    "#totalAmount": ctx.totalAmount != null,
    "#quoteLink": !!ctx.quoteLink,
  };

  const vars: Record<string, string> = {
    companyName: ctx.companyName ?? "",
    contactName: ctx.contactName ?? "there",
    contactEmail: ctx.contactEmail ?? "",
    threadSubject: ctx.threadSubject ?? "",
    standards: ctx.standards?.join(", ") ?? "",
    mandays: ctx.mandays != null ? String(ctx.mandays) : "",
    totalAmount: ctx.totalAmount != null ? ctx.totalAmount.toLocaleString() : "",
    quoteLink: ctx.quoteLink ?? "",
    quoteNumber: ctx.quoteNumber ?? "",
    quoteDate: ctx.quoteDate ?? new Date().toLocaleDateString("en-ZA"),
    program: ctx.program ?? "",
    quoteItems: ctx.quoteItems ?? "",
    standard: ctx.standard ?? "",
    enquiryType: ctx.enquiryType ?? "",
  };

  // Resolve sections first (keep inner content only when flag is true)
  let out = template.replace(/\{\{(#|\/)(\w+)\}\}([\s\S]*?)\{\{\/\2\}\}/g, (_m, kind, name, inner) => {
    if (kind === "/") return ""; // stray closer, shouldn't happen with greedy match
    return sections[`#${name}`] ? inner : "";
  });

  // Then simple variables
  out = out.replace(/\{\{(\w+)\}\}/g, (_m, name) => vars[name] ?? "");
  return out.trim();
}

export function getTemplates(): EmailTemplate[] {
  return TEMPLATES;
}

// Templates applicable to a lead stage (lead.stage, e.g. "QUOTED").
// Falls back to the pipeline status when stage is absent.
export function getTemplatesForLead(lead?: {
  stage?: string | null;
  status?: string | null;
} | null): EmailTemplate[] {
  const stage =
    lead?.stage ??
    ({
      new: "NEW",
      qualified: "NEW",
      quoted: "QUOTED",
      won: "CERTIFIED",
      lost: "LOST",
    }[lead?.status ?? ""] as string | undefined);
  if (!stage) return TEMPLATES;
  const s = stage.toUpperCase();
  return TEMPLATES.filter((t) => !t.stages || t.stages.includes(s));
}

export function renderTemplate(id: string, ctx: TemplateContext): { subject: string; body: string } | null {
  const t = TEMPLATES.find((t) => t.id === id);
  if (!t) return null;
  return { subject: render(t.subject, ctx), body: render(t.body, ctx) };
}
