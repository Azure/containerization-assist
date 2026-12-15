#!/usr/bin/env bash
set -euo pipefail

RG="${AGENT_EVAL_RESOURCE_GROUP:-ca-agent-eval}"
BASE="${AGENT_EVAL_CLUSTER:-ca-agent-eval-aks}"
LOCATION="${AGENT_EVAL_LOCATION:-southcentralus}"
K8S_VERSION="${AGENT_EVAL_K8S_VERSION:-}"
NAMESPACE="${AGENT_EVAL_NAMESPACE:-eval-ns}"
REGISTRY="${AGENT_EVAL_REGISTRY:-caagentevalacr.azurecr.io}"
ACR_NAME="${REGISTRY%%.*}"

log() { printf '[ensure-cluster] %s\n' "$*" >&2; }

idx_of() {
  local n="$1"
  if [[ "$n" == "$BASE" ]]; then echo 1; return; fi
  local base_re="${BASE//./\\.}"
  if [[ "$n" =~ ^${base_re}-([0-9]+)$ ]]; then echo "${BASH_REMATCH[1]}"; return; fi
  echo 0
}
name_for_idx() { local i="$1"; if [[ "$i" -le 1 ]]; then echo "$BASE"; else echo "${BASE}-${i}"; fi; }

if ! az group show -n "$RG" >/dev/null 2>&1; then
  log "resource group $RG missing — creating in $LOCATION"
  az group create -n "$RG" -l "$LOCATION" >/dev/null
fi

clusters=$(az aks list -g "$RG" --query '[].[name, provisioningState, sku.name]' -o tsv)
mapfile -t rows <<< "$clusters"

best_usable=""; best_usable_idx=-1; max_idx=0
for row in "${rows[@]}"; do
  [[ -z "$row" ]] && continue
  IFS=$'\t' read -r name state sku <<< "$row"
  i="$(idx_of "$name")"
  [[ "$i" -eq 0 ]] && continue
  (( i > max_idx )) && max_idx="$i"
  if [[ "$state" == "Succeeded" && "$sku" == "Automatic" ]]; then
    if (( i > best_usable_idx )); then best_usable="$name"; best_usable_idx="$i"; fi
  else
    log "skipping $name (state=$state sku=$sku)"
  fi
done

if [[ -n "$best_usable" ]]; then
  CLUSTER="$best_usable"
  log "reusing healthy cluster $CLUSTER"
else
  if (( max_idx == 0 )); then next_idx=1; else next_idx=$(( max_idx + 1 )); fi
  CLUSTER="$(name_for_idx "$next_idx")"
  log "no healthy Automatic cluster — creating $CLUSTER (loc=$LOCATION k8s=${K8S_VERSION:-default})"
  k8s_args=()
  [[ -n "$K8S_VERSION" ]] && k8s_args=(--kubernetes-version "$K8S_VERSION")
  az aks create -g "$RG" -n "$CLUSTER" \
    --location "$LOCATION" \
    --sku automatic "${k8s_args[@]}" >/dev/null
  log "created $CLUSTER"
fi

sku=$(az aks show -g "$RG" -n "$CLUSTER" --query sku.name -o tsv)
[[ "$sku" == Automatic ]] || { log "expected Automatic, got '$sku'"; exit 1; }
az aks get-credentials -g "$RG" -n "$CLUSTER" --context "$CLUSTER" --format exec --overwrite-existing >/dev/null
kubelogin convert-kubeconfig --context "$CLUSTER" -l azurecli

kubectl get namespace "$NAMESPACE" >/dev/null 2>&1 || kubectl create namespace "$NAMESPACE" >/dev/null

log "assuming the kubelet identity has pull access to $ACR_NAME; registry permissions were not verified"

log "ready: cluster=$CLUSTER ns=$NAMESPACE"
printf 'RESOLVED_CLUSTER=%s\n' "$CLUSTER"
