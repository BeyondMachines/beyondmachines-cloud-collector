# Azure (planned)

Azure is not built yet. This page says what is planned, so you know what to expect.

- **Runs as:** an Azure Function (Node.js, timer trigger, weekly), with a managed identity.
- **Lists:** public IP address resources (`Microsoft.Network/publicIPAddresses`) in one subscription. Front Door endpoints are listed as shared edge and never scanned.
- **Credential:** a short-lived access token for a separate, read-only identity with Reader on `Microsoft.Network/publicIPAddresses`. Sent encrypted, the same way as for AWS and Google Cloud.
- **Account:** the subscription ID (`azure_subscription_id` in the manifest).
- **Collector key:** in Azure Key Vault.
- **Deploy:** Bicep or Terraform.

The API already accepts `provider: azure` and the `azure.network.public_ip` and `azure.frontdoor.endpoint` resource types. See [../openapi.yaml](../openapi.yaml) and [../docs/build-your-own.md](../docs/build-your-own.md) if you want to build one now.

Want Azure sooner? Tell us at BeyondMachines support.
