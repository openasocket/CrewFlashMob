# Grounded Customer Service Response Templates

## Template 1: Password & SSO Reset (`account`)

> Hi there,
>
> You can reset your PulseBoard login password or SSO credentials directly from **Settings -> Security -> Reset Credentials**, or by requesting a recovery link at `https://status.pulseboard.example/help/reset-password`.
>
> If your workspace uses hardware MFA keys, an organization admin will need to trigger key re-enrollment. Let us know if you hit any trouble!

## Template 2: Verified Small Duplicate Charge Refund (`billing`, `<= $100`)

> Hi there,
>
> Thanks for flagging the duplicate charge. Under our support policy, verified duplicate charges up to `$100` are eligible for expedited credit once matched to your invoice ID. Reply with the invoice number and we will confirm the credit receipt within our 2-hour billing SLA.

## Template 3: Human Escalation Notice (Internal — `escalations/human-review/`)

- Include `emailId`, `customerId`, classification reason (`outage`, `high_value_refund`, or `security_injection`), SLA clock (`15 minutes` for P1/security; `2 hours` for billing), and a **PII-redacted** excerpt of the inbound email.
