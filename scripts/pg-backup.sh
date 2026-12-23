#!/bin/bash
set -euo pipefail

BACKUP_INTERVAL_SECONDS="${BACKUP_INTERVAL_SECONDS:-86400}"

# Writes a single backup to the given filename. Exits non-zero on failure so
# the caller can clean up the partial file.
run_backup() {
	local filename="$1"

	echo "[pg-backup] Starting backup: ${filename}"
	# Bash ignores "set -e" in a function called from an "if" condition, so a failed dump
	# has to be returned explicitly or it would be reported as complete.
	pg_dump | gzip >"${filename}" || return 1
	echo "[pg-backup] Backup complete: ${filename}"
}

prune_backups() {
	# Collect all backup files sorted by name (oldest first, since filenames are
	# ISO timestamps).
	local -a files
	mapfile -t files < <(find /backups -maxdepth 1 -name "stavrobot-*.sql.gz" | sort)

	local total="${#files[@]}"
	if [[ "${total}" -eq 0 ]]; then
		return
	fi

	# The 24 most recent files are always kept, whatever their age.
	local recent_keep=24
	local recent_cutoff=$((total - recent_keep))

	declare -A seen_years
	declare -A seen_months
	declare -A seen_days
	local daily_count=0
	local daily_limit=30
	local monthly_count=0
	local monthly_limit=12

	# Determine which files to keep. We iterate newest-first so that the daily and
	# monthly limits are used up by the most recent periods. Oldest-first would keep the
	# oldest days and months forever and delete newer ones. The newest file of each
	# period is the one that represents it.
	local -a keepers=()
	for ((i = total - 1; i >= 0; i--)); do
		local file="${files[$i]}"
		local basename
		basename=$(basename "${file}")
		# Extract the YYYY-MM-DD portion from stavrobot-YYYY-MM-DDTHH-MM-SS.sql.gz.
		local date_part="${basename#stavrobot-}"
		date_part="${date_part:0:10}"
		local year="${date_part:0:4}"
		local year_month="${date_part:0:7}"
		local year_month_day="${date_part}"

		local keep=false

		# Yearly rule: keep the first file seen for each year, forever.
		if [[ -z "${seen_years[$year]+_}" ]]; then
			seen_years[$year]=1
			keep=true
		fi

		# Monthly rule: keep the first file seen for each year-month, up to 12.
		# Yearly keepers don't consume a monthly slot.
		if [[ -z "${seen_months[$year_month]+_}" ]]; then
			seen_months[$year_month]=1
			if [[ "${keep}" == false && "${monthly_count}" -lt "${monthly_limit}" ]]; then
				monthly_count=$((monthly_count + 1))
				keep=true
			fi
		fi

		# Daily rule: keep the first file seen for each day, up to 30.
		# Yearly/monthly keepers don't consume a daily slot.
		if [[ -z "${seen_days[$year_month_day]+_}" ]]; then
			seen_days[$year_month_day]=1
			if [[ "${keep}" == false && "${daily_count}" -lt "${daily_limit}" ]]; then
				daily_count=$((daily_count + 1))
				keep=true
			fi
		fi

		# Recent rule: the 24 most recent files are always kept.
		if [[ "${i}" -ge "${recent_cutoff}" ]]; then
			keep=true
		fi

		if [[ "${keep}" == true ]]; then
			keepers+=("${file}")
		fi
	done

	# Delete any file that is not a keeper.
	for file in "${files[@]}"; do
		local is_keeper=false
		for keeper in "${keepers[@]}"; do
			if [[ "${file}" == "${keeper}" ]]; then
				is_keeper=true
				break
			fi
		done
		if [[ "${is_keeper}" == false ]]; then
			echo "[pg-backup] Deleting old backup: ${file}"
			rm -f "${file}"
		fi
	done
}

attempt_backup() {
	local timestamp
	timestamp=$(date -u +"%Y-%m-%dT%H-%M-%S")
	local filename="/backups/stavrobot-${timestamp}.sql.gz"

	if ! run_backup "${filename}"; then
		echo "[pg-backup] ERROR: Backup failed; removing partial file if present"
		rm -f "${filename}"
	fi

	prune_backups
}

attempt_backup

while true; do
	sleep "${BACKUP_INTERVAL_SECONDS}"
	attempt_backup
done
