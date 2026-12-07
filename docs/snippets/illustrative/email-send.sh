# Illustrative: shows the shape of the call. Replace the placeholders for your project.

# Refuses, since a direct email call has no sender (422 No email sender is configured).
curl -X POST "<gateway-url>/@<project-slug>/extensions/infobip/api/email/send" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{
  "idempotency_key": "<idempotency-key>",
  "to": "<to>"
}'
